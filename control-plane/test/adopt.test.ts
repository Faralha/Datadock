// Adopsi database PostgreSQL yang sudah ada (src/adopt.ts) terhadap instance asli
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync } from 'node:fs'
import postgres from 'postgres'
import { createTestContext, randomProjectId } from './helpers.ts'
import { adoptDatabase, checkAdoption, revokeAdoption, type AdoptInput } from '../src/adopt.ts'
import { engineDriver } from '../src/engines/index.ts'

const ROOT = process.env.PG_ROOT_URL!
const ADMIN_ROLE = decodeURIComponent(new URL(process.env.PG_ADMIN_URL!).username)
const P = randomProjectId()
const MAINT = 31, ADMIN = 32
const LEGACY = { database: `legacy_${P}_db`, user: `legacy_${P}`, password: 'legacy-Pass-1' }
// Database lama kedua, diadopsi lewat API admin (formulir web)
const WEB = { database: `webadopt_${P}_db`, user: `webadopt_${P}`, password: 'web-Pass-1' }
const rootCreds = { rootUser: decodeURIComponent(new URL(ROOT).username), rootPassword: decodeURIComponent(new URL(ROOT).password) }

let t: Awaited<ReturnType<typeof createTestContext>>
const cookies: Record<string, string> = {}
const root = postgres(ROOT, { max: 1, onnotice: () => {} })
let adoptedId = ''
let currentPassword = LEGACY.password

const input = (over: Partial<AdoptInput> = {}): AdoptInput =>
  ({ projectId: P, environment: 'prod', name: 'legacy', ciVariables: true, ...LEGACY, ...over })
const blocks = (r: { findings: { level: string; message: string }[] }) => r.findings.filter(f => f.level === 'block').map(f => f.message).join('\n')

function connect(database: string, as?: { user: string; password: string }) {
  const u = new URL(ROOT)
  u.pathname = '/' + database
  if (as) { u.username = as.user; u.password = as.password }
  return postgres(u.toString(), { max: 1, onnotice: () => {} })
}

async function membershipCount() {
  const [r] = await root`SELECT COUNT(*)::int AS n FROM pg_auth_members m
    WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = ${LEGACY.user}) AND m.member = (SELECT oid FROM pg_roles WHERE rolname = ${ADMIN_ROLE})`
  return r.n
}

beforeAll(async () => {
  t = await createTestContext()
  t.gitlab.addUser(MAINT, 'pemilik-lama'); t.gitlab.addUser(ADMIN, 'ops-lama')
  t.gitlab.addProject(P, 'lab/aplikasi-lama')
  t.gitlab.setMember(P, MAINT, 40)
  t.gitlab.addGroupMember('lab/devops', ADMIN)
  cookies.maint = await t.login(MAINT)
  cookies.admin = await t.login(ADMIN)

  // Database "lama": dibuat di luar DataDock, dengan data milik user-nya sendiri
  await root.unsafe(`CREATE ROLE ${LEGACY.user} LOGIN PASSWORD '${LEGACY.password}'`)
  await root.unsafe(`CREATE DATABASE ${LEGACY.database} OWNER ${LEGACY.user}`)
  const legacy = connect(LEGACY.database, LEGACY)
  await legacy`CREATE TABLE notes (id serial PRIMARY KEY, body text)`
  await legacy`INSERT INTO notes (body) VALUES ('data lama')`
  await legacy.end()
  await root.unsafe(`CREATE ROLE ${WEB.user} LOGIN PASSWORD '${WEB.password}'`)
  await root.unsafe(`CREATE DATABASE ${WEB.database} OWNER ${WEB.user}`)
})

afterAll(async () => {
  await root.unsafe(`DROP DATABASE IF EXISTS ${LEGACY.database} WITH (FORCE)`)
  await root.unsafe(`DROP ROLE IF EXISTS ${LEGACY.user}`)
  await root.unsafe(`DROP DATABASE IF EXISTS ${WEB.database} WITH (FORCE)`)
  await root.unsafe(`DROP ROLE IF EXISTS ${WEB.user}`)
  await root.end()
  await t.close()
})

describe('pemeriksaan sebelum adopsi', () => {
  test('ditolak: password salah, project tidak dikenal, nama di luar pola', async () => {
    expect(blocks(await checkAdoption(t.ctx, ROOT, input({ password: 'salah' })))).toContain('password yang diberikan gagal')
    expect(blocks(await checkAdoption(t.ctx, ROOT, input({ projectId: P + 7 })))).toContain('belum dikenal DataDock')
    expect(blocks(await checkAdoption(t.ctx, ROOT, input({ database: 'Legacy-DB' })))).toContain('hanya mengelola nama huruf kecil')
    expect(blocks(await checkAdoption(t.ctx, ROOT, input({ user: 'tidak_ada_user' })))).toContain('tidak ada di instance')
  })

  test('ditolak: hak role terlalu luas', async () => {
    await root.unsafe(`ALTER ROLE ${LEGACY.user} CREATEDB`)
    try {
      expect(blocks(await checkAdoption(t.ctx, ROOT, input()))).toContain('CREATEDB')
    } finally {
      await root.unsafe(`ALTER ROLE ${LEGACY.user} NOCREATEDB`)
    }
  })

  test('ditolak: objek milik user lain (backup akan gagal)', async () => {
    const s = connect(LEGACY.database)
    await s`CREATE TABLE milik_root (x int)`
    try {
      const msg = blocks(await checkAdoption(t.ctx, ROOT, input()))
      expect(msg).toContain('objek milik user lain')
      expect(msg).toContain('public.milik_root')
    } finally {
      await s`DROP TABLE milik_root`
      await s.end()
    }
  })

  test('ditolak: CI/CD variable dengan nama sama sudah dipakai pipeline (scope sama atau *)', async () => {
    t.gitlab.setVariable(P, { key: 'BENTROK_DB_PASSWORD', value: 'dari-pipeline', masked: false, environment_scope: '*' })
    expect(blocks(await checkAdoption(t.ctx, ROOT, input({ name: 'bentrok' })))).toContain('BENTROK_DB_PASSWORD (scope *) sudah ada')
    // Tanpa CI/CD variable tidak ada yang bisa tertimpa
    expect(blocks(await checkAdoption(t.ctx, ROOT, input({ name: 'bentrok', ciVariables: false })))).toBe('')
  })

  test('ditolak: ukuran melewati quota penyimpanan project', async () => {
    t.ctx.db.query(`UPDATE quotas SET max_size_mb = 0 WHERE project_id = ?`).run(P)
    try {
      expect(blocks(await checkAdoption(t.ctx, ROOT, input()))).toContain('melewati sisa quota penyimpanan')
    } finally {
      t.ctx.db.query(`UPDATE quotas SET max_size_mb = 1024 WHERE project_id = ?`).run(P)
    }
  })
})

describe('adopsi', () => {
  test('peringatan (CONNECT untuk PUBLIC) butuh persetujuan; setelah disetujui database diambil alih', async () => {
    const dry = await adoptDatabase(t.ctx, ROOT, input(), { acceptWarnings: false })
    expect(dry.adopted).toBe(false)
    expect(dry.findings.map(f => f.message).join('\n')).toContain('hak PUBLIC')
    expect(await membershipCount()).toBe(0)

    const r = await adoptDatabase(t.ctx, ROOT, input(), { acceptWarnings: true })
    expect(r.adopted).toBe(true)
    if (!r.adopted) return
    adoptedId = r.id
    expect(await membershipCount()).toBe(1)
    expect(r.ci?.failed).toBe(0)
    expect(r.backup.status).toBe('ok')
    expect(existsSync(r.backup.path)).toBe(true)
    const vars = t.gitlab.variables(P).filter(v => v.key.startsWith('LEGACY_'))
    expect(vars.map(v => v.key).sort()).toContain('LEGACY_DATABASE_URL')
    expect(vars.every(v => v.environment_scope === 'prod')).toBe(true)
  })

  test('tampil di project sebagai adopsi; adopsi ulang dan revoke ditolak selama masih dipakai', async () => {
    const r = await t.call('GET', `/api/databases/${adoptedId}`, { cookie: cookies.maint })
    expect(r.status).toBe(200)
    expect(r.data.adopted).toBe(true)
    expect(r.data.connection.database).toBe(LEGACY.database)
    expect(r.data.connection.user).toBe(LEGACY.user)
    expect(blocks(await checkAdoption(t.ctx, ROOT, input({ name: 'lagi' })))).toContain('sudah dikelola DataDock')
    await expect(revokeAdoption(t.ctx, ROOT, LEGACY.user)).rejects.toThrow('masih dipakai')
  })

  test('rotasi dikunci sampai admin membukanya; credential lama tetap berlaku', async () => {
    const detail = await t.call('GET', `/api/databases/${adoptedId}`, { cookie: cookies.maint })
    expect(detail.data.rotationLocked).toBe(true)
    const locked = await t.call('POST', `/api/databases/${adoptedId}/password/rotate`, { cookie: cookies.maint })
    expect(locked.status).toBe(409)
    expect(locked.data.error).toContain('dikunci')
    expect((await engineDriver(t.ctx.engines, 'postgres').tenantCanConnect(LEGACY.database, LEGACY.user, LEGACY.password))).toBe(true)
    expect((await t.call('POST', `/api/databases/${adoptedId}/rotation-lock`, { cookie: cookies.maint, body: { locked: false } })).status).toBe(403)
    const open = await t.call('POST', `/api/databases/${adoptedId}/rotation-lock`, { cookie: cookies.admin, body: { locked: false } })
    expect(open.status).toBe(200)
    expect(open.data.rotationLocked).toBe(false)
  })

  test('rotasi password dan quota keras bekerja lewat dbaas_admin; data utuh', async () => {
    expect((await t.call('POST', `/api/databases/${adoptedId}/password/rotate`, { cookie: cookies.maint })).status).toBe(200)
    currentPassword = (await t.call('POST', `/api/databases/${adoptedId}/password/reveal`, { cookie: cookies.maint })).data.password
    expect(currentPassword).not.toBe(LEGACY.password)

    const driver = engineDriver(t.ctx.engines, 'postgres')
    await driver.setWriteMode(LEGACY.database, LEGACY.user, 'blocked')
    const [blocked] = await root`SELECT rolconnlimit FROM pg_roles WHERE rolname = ${LEGACY.user}`
    expect(blocked.rolconnlimit).toBe(0)
    await driver.setWriteMode(LEGACY.database, LEGACY.user, 'none')
    const [restored] = await root`SELECT rolconnlimit FROM pg_roles WHERE rolname = ${LEGACY.user}`
    expect(restored.rolconnlimit).toBe(-1)

    const legacy = connect(LEGACY.database, { user: LEGACY.user, password: currentPassword })
    expect((await legacy`SELECT body FROM notes`)[0].body).toBe('data lama')
    await legacy.end()
  })

  test('hapus ditolak; detach hanya admin, database dan data tetap ada', async () => {
    const del = await t.call('DELETE', `/api/databases/${adoptedId}`, { cookie: cookies.maint, body: { confirm: 'legacy' } })
    expect(del.status).toBe(409)
    expect((await t.call('POST', `/api/databases/${adoptedId}/detach`, { cookie: cookies.maint, body: { confirm: 'legacy' } })).status).toBe(403)
    expect((await t.call('POST', `/api/databases/${adoptedId}/detach`, { cookie: cookies.admin, body: { confirm: 'salah' } })).status).toBe(400)
    expect((await t.call('POST', `/api/databases/${adoptedId}/detach`, { cookie: cookies.admin, body: { confirm: 'legacy' } })).status).toBe(200)

    expect((await t.call('GET', `/api/databases/${adoptedId}`, { cookie: cookies.maint })).status).toBe(404)
    expect(t.gitlab.variables(P).filter(v => v.key.startsWith('LEGACY_'))).toEqual([])
    const legacy = connect(LEGACY.database, { user: LEGACY.user, password: currentPassword })
    expect((await legacy`SELECT count(*)::int AS n FROM notes`)[0].n).toBe(1)
    await legacy.end()
  })

  test('revoke setelah detach mencabut hak dbaas_admin atas user lama', async () => {
    await revokeAdoption(t.ctx, ROOT, LEGACY.user)
    expect(await membershipCount()).toBe(0)
  })
})

describe('adopsi dari formulir admin (password root per permintaan)', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    projectId: P, environment: 'prod', name: 'webapp', database: WEB.database, user: WEB.user, password: WEB.password,
    ciVariables: false, ...rootCreds, ...over,
  })

  test('hanya admin; password root salah ditolak dengan pesan jelas', async () => {
    expect((await t.call('POST', '/api/admin/adopt', { cookie: cookies.maint, body: body({ check: true }) })).status).toBe(403)
    const wrong = await t.call('POST', '/api/admin/adopt', { cookie: cookies.admin, body: body({ check: true, rootPassword: 'bukan-ini' }) })
    expect(wrong.status).toBe(400)
    expect(wrong.data.error).toContain('login root gagal')
    expect((await t.call('POST', '/api/admin/adopt', { cookie: cookies.admin, body: body({ password: '' }) })).status).toBe(400)
  })

  test('periksa dulu, lalu adopsi tanpa CI/CD variable dan dengan rotasi terkunci', async () => {
    const check = await t.call('POST', '/api/admin/adopt', { cookie: cookies.admin, body: body({ check: true }) })
    expect(check.status).toBe(200)
    expect(check.data.findings.every((f: any) => f.level === 'warn')).toBe(true)

    const before = t.gitlab.variables(P).length
    const r = await t.call('POST', '/api/admin/adopt', { cookie: cookies.admin, body: body({ acceptWarnings: true }) })
    expect(r.status).toBe(200)
    expect(r.data.adopted).toBe(true)
    expect(r.data.database).toMatchObject({ adopted: true, ciVariables: false, rotationLocked: true })
    expect(r.data.database.connection).toMatchObject({ database: WEB.database, user: WEB.user })
    expect(r.data.backup.status).toBe('ok')
    expect(r.data.ciFailed).toBeNull()
    expect(t.gitlab.variables(P).length).toBe(before)
    // Password tidak berubah: pipeline lama tetap bisa masuk
    expect(await engineDriver(t.ctx.engines, 'postgres').tenantCanConnect(WEB.database, WEB.user, WEB.password)).toBe(true)
    // Admin yang mengadopsi tercatat; password tidak pernah masuk audit
    const audit = t.ctx.db.query(`SELECT actor_username, detail FROM audit_events WHERE action = 'database.adopt' ORDER BY id DESC LIMIT 1`).get() as any
    expect(audit.actor_username).toBe('ops-lama')
    expect(audit.detail).not.toContain(WEB.password)
    expect(audit.detail).not.toContain(rootCreds.rootPassword)

    expect((await t.call('POST', `/api/databases/${r.data.database.id}/detach`, { cookie: cookies.admin, body: { confirm: 'webapp' } })).status).toBe(200)
    await revokeAdoption(t.ctx, ROOT, WEB.user)
  })
})
