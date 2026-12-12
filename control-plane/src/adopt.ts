// Ambil alih database PostgreSQL yang sudah ada di instance (dengan user, password, dan datanya) ke sebuah project.
// Dijalankan admin di server, sekali per database. Akun root hanya diberikan untuk run ini, tidak disimpan:
//
//   docker exec -it -e PG_ROOT_URL='postgres://postgres:...@host:5432/postgres' prod_datadock \
//     bun src/adopt.ts --project 142 --env prod --name app --database legacy_db --user legacy_user [--ci-variables] [--yes]
//
// Admin juga bisa mengadopsi dari web (Admin → Adopsi) dengan password root yang diketik per adopsi; keduanya
// memakai fungsi yang sama di bawah. Setelah diadopsi, nama, user, dan password database tidak berubah, dan rotasi
// password dikunci sampai admin membukanya. --ci-variables membuat CI/CD variable DataDock (default tidak).
//
//   docker exec -it -e PG_ROOT_URL=... prod_datadock bun src/adopt.ts --revoke --user legacy_user
//
// Password user lama diminta interaktif (atau dari env ADOPT_PASSWORD), tidak lewat argumen.
// Root dipakai untuk memeriksa instance dan untuk satu GRANT: dbaas_admin menjadi admin atas user lama, supaya
// rotasi password, quota, dan backup bekerja sama seperti database buatan DataDock.
import { parseArgs } from 'node:util'
import postgres from 'postgres'
import { engineConfig, loadConfig } from './config.ts'
import { engineDriver, ident } from './engines/index.ts'
import { ACTIVE, ENV_RE, NAME_RE, type DatabaseRow } from './services/databases.ts'
import { variableKeys } from './services/ci-variables.ts'
import type { Actor, Audit } from './audit.ts'
import type { Config } from './config.ts'
import type { Db } from './db.ts'
import type { Gitlab } from './gitlab.ts'
import type { Engines } from './engines/index.ts'
import type { Cipher } from './crypto.ts'
import type { DatabaseService } from './services/databases.ts'
import type { CiVariableService } from './services/ci-variables.ts'
import type { BackupService } from './services/backups.ts'

// Bagian context yang dipakai adopsi; dirakit di buildContext dan juga diberikan ke API admin
export type AdoptContext = {
  cfg: Config; db: Db; gitlab: Gitlab; engines: Engines; cipher: Cipher; audit: Audit
  databases: DatabaseService; ci: CiVariableService; backups: BackupService
}
type Context = AdoptContext
// ciVariables: buat CI/CD variable DataDock untuk database ini. Default mati: pipeline yang sudah ada biasanya
// punya credential sendiri, dan variable dengan nama yang sama tidak boleh tertimpa.
export type AdoptInput = {
  projectId: number; environment: string; name: string; database: string; user: string; password: string; ciVariables: boolean
}
export type Finding = { level: 'block' | 'warn'; message: string }

// Root URL ke instance yang sama dengan yang dipakai control plane (PG_HOST/PG_PORT), untuk formulir admin
export function rootUrlFor(ctx: Context, rootUser: string, rootPassword: string) {
  const u = new URL(engineConfig(ctx.cfg, 'postgres').adminUrl)
  u.username = encodeURIComponent(rootUser)
  u.password = encodeURIComponent(rootPassword)
  u.pathname = '/postgres'
  return u.toString()
}

const MB = 1024 * 1024
const ROLE_FLAGS = [['rolsuper', 'SUPERUSER'], ['rolcreatedb', 'CREATEDB'], ['rolcreaterole', 'CREATEROLE'],
  ['rolreplication', 'REPLICATION'], ['rolbypassrls', 'BYPASSRLS']] as const

const adminRole = (ctx: Context) => decodeURIComponent(new URL(engineConfig(ctx.cfg, 'postgres').adminUrl).username)
const rootSql = (rootUrl: string, database?: string) => {
  const u = new URL(rootUrl)
  if (database) u.pathname = '/' + database
  return postgres(u.toString(), { max: 1, connect_timeout: 10, onnotice: () => {} })
}
const validIdent = (s: string) => { try { ident(s); return true } catch { return false } }

// Semua pemeriksaan bersifat baca saja. block = adopsi ditolak; warn = butuh persetujuan (--yes).
export async function checkAdoption(ctx: Context, rootUrl: string, input: AdoptInput) {
  const findings: Finding[] = []
  const block = (message: string) => findings.push({ level: 'block', message })
  const warn = (message: string) => findings.push({ level: 'warn', message })
  const { db, cfg } = ctx
  let sizeBytes = 0

  if (!cfg.engines.postgres) {
    block('engine postgres tidak aktif di control plane ini (env ENGINES)')
    return { findings, sizeBytes }
  }
  if (!ENV_RE.test(input.environment)) block('--env: huruf kecil/angka, diawali huruf, maks 12 karakter (samakan dengan environment GitLab)')
  if (!NAME_RE.test(input.name)) block('--name: huruf kecil/angka/_, diawali huruf, maks 24 karakter (jadi prefiks CI variable)')
  for (const [flag, v] of [['--database', input.database], ['--user', input.user]] as const)
    if (!validIdent(v)) block(`${flag} "${v}": DataDock hanya mengelola nama huruf kecil, angka, atau _ (maks 63 karakter, diawali huruf)`)

  const quota = db.query(`SELECT * FROM quotas WHERE project_id = ?`).get(input.projectId) as
    { max_databases: number; max_size_mb: number } | null
  if (!quota) block(`project ${input.projectId} belum dikenal DataDock: salah satu anggotanya perlu login sekali dulu`)
  const dup = db.query(`SELECT engine FROM databases WHERE project_id = ? AND environment = ? AND name = ? AND ${ACTIVE}`)
    .get(input.projectId, input.environment, input.name) as { engine: string } | null
  if (dup) block(`nama "${input.name}" sudah dipakai database ${dup.engine} di environment ${input.environment} project ini`)
  const taken = db.query(`SELECT project_id FROM databases WHERE engine = 'postgres' AND physical_name = ? AND status NOT IN ('deleted', 'failed')`)
    .get(input.database) as { project_id: number } | null
  if (taken) block(`database ${input.database} sudah dikelola DataDock (project ${taken.project_id})`)
  if (findings.some(f => f.level === 'block')) return { findings, sizeBytes }

  // Variable yang sudah dipakai pipeline tidak boleh ditimpa (dan nanti ikut terhapus saat database dilepas).
  // Scope "*" ikut dihitung karena berlaku juga di environment ini.
  if (input.ciVariables && cfg.ciVariablesEnabled) {
    const keys = new Set(Object.values(variableKeys(input.name)))
    const existing = await ctx.gitlab.listVariables(input.projectId).catch((e: Error) => {
      block(`tidak bisa membaca CI/CD variable project dari GitLab: ${e.message}`)
      return []
    })
    const clash = existing.filter(v => keys.has(v.key) && (v.environment_scope === input.environment || v.environment_scope === '*'))
    if (clash.length) block(`CI/CD variable ${clash.map(v => `${v.key} (scope ${v.environment_scope})`).join(', ')} sudah ada di project. `
      + 'Pilih --name lain, atau adopsi tanpa CI/CD variable')
  }

  const sql = rootSql(rootUrl)
  try {
    const [role] = await sql`SELECT oid::int AS oid, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin
      FROM pg_roles WHERE rolname = ${input.user}`
    const [dbr] = await sql`SELECT datdba::int AS owner, pg_get_userbyid(datdba) AS owner_name, datacl::text AS acl,
      pg_database_size(oid)::bigint AS size FROM pg_database WHERE datname = ${input.database}`
    if (!role) block(`user ${input.user} tidak ada di instance`)
    if (!dbr) block(`database ${input.database} tidak ada di instance`)
    if (!role || !dbr) return { findings, sizeBytes }
    sizeBytes = Number(dbr.size)

    const flags = ROLE_FLAGS.filter(([k]) => role[k]).map(([, label]) => label)
    if (flags.length) block(`user ${input.user} punya hak ${flags.join(', ')}, terlalu luas untuk tenant DataDock. Cabut dulu, mis. ALTER ROLE ${input.user} NO${flags[0]}`)
    if (!role.rolcanlogin) block(`user ${input.user} tidak bisa login (NOLOGIN)`)
    if (dbr.owner !== role.oid) block(`database ${input.database} milik ${dbr.owner_name}, bukan ${input.user}. Ubah dengan ALTER DATABASE ${input.database} OWNER TO ${input.user}`)

    const memberOf = await sql`SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
      WHERE m.member = ${role.oid} ORDER BY 1`
    if (memberOf.length) warn(`user ${input.user} anggota role ${memberOf.map(r => r.rolname).join(', ')}: ${adminRole(ctx)} ikut mewarisi hak role tersebut`)
    const ownsOther = await sql`SELECT datname FROM pg_database WHERE datdba = ${role.oid} AND datname <> ${input.database} ORDER BY 1`
    if (ownsOther.length) warn(`user ${input.user} juga pemilik database ${ownsOther.map(r => r.datname).join(', ')}: ${adminRole(ctx)} ikut bisa mengelolanya`)
    // datacl NULL = hak default, termasuk CONNECT untuk PUBLIC
    if (dbr.acl === null || /(^|[{,])=[A-Za-z*]*c/.test(dbr.acl))
      warn(`semua user di instance boleh CONNECT ke ${input.database} (hak PUBLIC). Dibiarkan; cabut manual bila tidak dibutuhkan aplikasi lain`)

    // pg_dump berjalan sebagai dbaas_admin, yang hanya bisa membaca objek milik user lama (lewat keanggotaan role)
    const dbsql = rootSql(rootUrl, input.database)
    try {
      const foreign = await dbsql`SELECT n.nspname || '.' || c.relname AS name, pg_get_userbyid(c.relowner) AS owner
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND c.relowner <> ${role.oid}
          AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
        ORDER BY 1 LIMIT 6`
      if (foreign.length) block(`objek milik user lain di ${input.database}, backup DataDock akan gagal: `
        + foreign.slice(0, 5).map(r => `${r.name} (${r.owner})`).join(', ') + (foreign.length > 5 ? ', …' : '')
        + `. Ubah pemiliknya ke ${input.user}`)
    } finally {
      await dbsql.end()
    }

    if (quota) {
      const u = db.query(`SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS size FROM databases WHERE project_id = ? AND ${ACTIVE}`)
        .get(input.projectId) as { count: number; size: number }
      if (u.count >= quota.max_databases)
        block(`quota jumlah database project penuh (${u.count} dari ${quota.max_databases}). Naikkan dulu di Admin → Quota`)
      if (u.size + sizeBytes > quota.max_size_mb * MB)
        block(`ukuran ${Math.ceil(sizeBytes / MB)} MB melewati sisa quota penyimpanan project (${Math.floor(Math.max(0, quota.max_size_mb * MB - u.size) / MB)} dari ${quota.max_size_mb} MB). `
          + 'Naikkan dulu di Admin → Quota, kalau tidak database langsung jadi read-only')
    }
  } finally {
    await sql.end()
  }

  if (!(await engineDriver(ctx.engines, 'postgres').tenantCanConnect(input.database, input.user, input.password)))
    block(`login sebagai ${input.user} ke ${input.database} dengan password yang diberikan gagal`)
  return { findings, sizeBytes }
}

// Jalankan pemeriksaan lalu, bila lolos (peringatan disetujui), ambil alih database itu
export async function adoptDatabase(ctx: Context, rootUrl: string, input: AdoptInput,
  opts: { acceptWarnings: boolean; actor?: Actor; ip?: string | null }) {
  const { findings, sizeBytes } = await checkAdoption(ctx, rootUrl, input)
  if (findings.some(f => f.level === 'block') || (!opts.acceptWarnings && findings.length)) return { adopted: false as const, findings }

  const sql = rootSql(rootUrl)
  try {
    await sql.unsafe(`GRANT ${ident(input.user)} TO ${ident(adminRole(ctx))} WITH ADMIN OPTION, INHERIT TRUE, SET TRUE`)
  } finally {
    await sql.end()
  }

  const { db, cipher, audit } = ctx
  const id = crypto.randomUUID()
  db.transaction(() => {
    // Rotasi dikunci: credential lama dipakai pipeline yang sudah ada, admin membukanya bila sudah siap
    db.query(`INSERT INTO databases (id, project_id, engine, environment, name, physical_name, status, origin, size_bytes, size_checked_at,
        ci_variables, rotation_locked, created_by)
      VALUES (?, ?, 'postgres', ?, ?, ?, 'ready', 'adopted', ?, datetime('now'), ?, 1, ?)`)
      .run(id, input.projectId, input.environment, input.name, input.database, sizeBytes, input.ciVariables ? 1 : 0, opts.actor?.id ?? null)
    db.query(`INSERT INTO credentials (database_id, db_user, password_enc) VALUES (?, ?, ?)`).run(id, input.user, cipher.encrypt(input.password))
  })()
  audit.log({ actor: opts.actor ?? null, action: 'database.adopt', target: `database:${id}`, projectId: input.projectId, result: 'ok', ip: opts.ip,
    detail: { database: input.database, user: input.user, environment: input.environment, name: input.name, ciVariables: input.ciVariables,
      warnings: findings.map(f => f.message) } })

  const row = ctx.databases.get(id) as DatabaseRow
  const ci = input.ciVariables ? await ctx.ci.sync(row).catch((e: Error) => ({ failed: -1, error: e.message })) : null
  // Backup pertama langsung, supaya terbukti dbaas_admin bisa membaca semua data
  const backup = await ctx.backups.run(row, 'manual')
  return { adopted: true as const, id, findings, ci, backup }
}

// Cabut GRANT dari adopsi. Hanya untuk user yang sudah tidak dipakai database aktif mana pun (sudah di-detach).
export async function revokeAdoption(ctx: Context, rootUrl: string, user: string) {
  const inUse = ctx.db.query(`SELECT d.physical_name FROM databases d JOIN credentials c ON c.database_id = d.id
    WHERE d.engine = 'postgres' AND c.db_user = ? AND d.status NOT IN ('deleted', 'failed')`).get(user) as { physical_name: string } | null
  if (inUse) throw new Error(`user ${user} masih dipakai database ${inUse.physical_name} di DataDock; lepas (detach) dulu`)
  const sql = rootSql(rootUrl)
  try {
    await sql.unsafe(`REVOKE ${ident(user)} FROM ${ident(adminRole(ctx))}`)
  } finally {
    await sql.end()
  }
  ctx.audit.log({ actor: null, action: 'database.adopt.revoke', target: `role:${user}`, result: 'ok' })
}

// Password tanpa echo dari terminal (docker exec -it), atau dari ADOPT_PASSWORD
async function readSecret(label: string) {
  if (process.env.ADOPT_PASSWORD) return process.env.ADOPT_PASSWORD
  if (!process.stdin.isTTY) throw new Error('password dibutuhkan: jalankan dengan docker exec -it, atau isi env ADOPT_PASSWORD')
  process.stdout.write(label)
  process.stdin.setRawMode(true)
  let s = ''
  try {
    for await (const chunk of process.stdin) {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return s
        if (ch === '\u0003') process.exit(130)
        s = ch === '\u007f' || ch === '\b' ? s.slice(0, -1) : s + ch
      }
    }
    return s
  } finally {
    process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stdout.write('\n')
  }
}

if (import.meta.main) {
  const { values: a } = parseArgs({
    options: {
      project: { type: 'string' }, env: { type: 'string' }, name: { type: 'string' },
      database: { type: 'string' }, user: { type: 'string' }, yes: { type: 'boolean' }, revoke: { type: 'boolean' },
      'ci-variables': { type: 'boolean' },
    },
  })
  const rootUrl = process.env.PG_ROOT_URL
  if (!rootUrl) {
    console.error('PG_ROOT_URL wajib diisi untuk run ini: docker exec -it -e PG_ROOT_URL=... prod_datadock bun src/adopt.ts ...')
    process.exit(1)
  }
  // Dimuat dinamis supaya index.ts → app.ts → adopt.ts tidak jadi import melingkar
  const { buildContext } = await import('./index.ts')
  const ctx = buildContext(loadConfig())
  let code = 0
  try {
    if (a.revoke) {
      if (!a.user) throw new Error('--revoke butuh --user')
      await revokeAdoption(ctx, rootUrl, a.user)
      console.log(`hak ${adminRole(ctx)} atas ${a.user} dicabut`)
    } else {
      const missing = ['project', 'env', 'name', 'database', 'user'].filter(k => !a[k as keyof typeof a])
      if (missing.length) throw new Error(`argumen wajib: ${missing.map(k => '--' + k).join(', ')}`)
      const input: AdoptInput = {
        projectId: Number(a.project), environment: a.env!, name: a.name!, database: a.database!, user: a.user!,
        ciVariables: !!a['ci-variables'],
        password: await readSecret(`Password ${a.user} (tidak ditampilkan): `),
      }
      const r = await adoptDatabase(ctx, rootUrl, input, { acceptWarnings: !!a.yes })
      for (const f of r.findings) console.log(`${f.level === 'block' ? '✗ DITOLAK ' : '! PERINGATAN'}  ${f.message}`)
      if (!r.adopted) {
        const blocked = r.findings.some(f => f.level === 'block')
        console.log(blocked ? '\nAdopsi dibatalkan. Perbaiki yang ditolak, lalu jalankan ulang.'
          : '\nTidak ada yang diubah. Bila peringatan di atas bisa diterima, jalankan ulang dengan --yes.')
        code = blocked ? 1 : 2
      } else {
        console.log(`\n✓ ${input.database} diadopsi ke project ${input.projectId} (${input.environment}/${input.name}), id ${r.id}`)
        console.log(!r.ci ? '- CI/CD variable tidak dibuat (pipeline tetap memakai credential lamanya)'
          : r.ci.failed === 0 ? '✓ CI/CD variable dibuat' : '! CI/CD variable belum lengkap (dicoba ulang otomatis tiap 15 menit)')
        console.log('- rotasi password dikunci; admin bisa membukanya di tab Pengaturan database')
        console.log(r.backup.status === 'ok' ? `✓ backup pertama berhasil (${r.backup.size_bytes} byte)` : `✗ backup pertama gagal: ${r.backup.error}`)
        if (r.backup.status !== 'ok') code = 3
      }
    }
  } catch (e: any) {
    console.error(`gagal: ${e.message}`)
    code = 1
  }
  await ctx.close()
  process.exit(code)
}
