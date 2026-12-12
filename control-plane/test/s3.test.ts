// Engine s3 (object storage) lewat HTTP API, terhadap Garage palsu (test/fake-garage.ts) + GitLab palsu.
// Uji driver terhadap Garage asli ada di test/garage.test.ts (opsional, butuh GARAGE_TEST_ADMIN_URL).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync } from 'node:fs'
import { createTestContext, randomProjectId } from './helpers.ts'
import { startFakeGarage, type FakeGarage } from './fake-garage.ts'
import { objectPath, s3fetch } from '../src/engines/sigv4.ts'

const ADMIN_TOKEN = 'garage-admin-token-test'
const ENV_KEYS = ['ENGINES', 'S3_ADMIN_URL', 'S3_ADMIN_TOKEN', 'S3_ENDPOINT', 'PUBLIC_S3_HOST', 'PUBLIC_S3_PORT', 'PUBLIC_S3_URL']
let t: Awaited<ReturnType<typeof createTestContext>>
let garage: FakeGarage
const P = randomProjectId(), OTHER = P + 1
const DEV = 31, MAINT = 32, ADMIN = 34, OUTSIDER = 35
const cookies: Record<number, string> = {}
const created: Record<string, any> = {}
const saved: Record<string, string | undefined> = {}

// Operasi sebagai aplikasi tenant: key dari CI/CD variable, langsung ke endpoint S3
const tenant = (ak: string, sk: string) => {
  const call = (method: string, bucket: string, key: string, body?: BodyInit) =>
    s3fetch(garage.url, 'us-east-1', { accessKeyId: ak, secretAccessKey: sk }, method, objectPath(bucket, key), {}, body)
      .then(async r => ({ status: r.status, text: await r.text() }))
  return {
    put: (bucket: string, key: string, size = 16) => call('PUT', bucket, key, new Uint8Array(size).fill(97)),
    get: (bucket: string, key: string) => call('GET', bucket, key),
    list: (bucket: string) => s3fetch(garage.url, 'us-east-1', { accessKeyId: ak, secretAccessKey: sk }, 'GET', `/${bucket}`, { 'list-type': '2' })
      .then(r => r.status),
  }
}
const vars = (pid: number, prefix: string) =>
  Object.fromEntries(t.gitlab.variables(pid).filter(v => v.key.startsWith(prefix)).map(v => [v.key, v]))
const credsOf = (pid: number, prefix: string) => {
  const v = vars(pid, prefix)
  return { ak: v[`${prefix}_S3_ACCESS_KEY`]?.value, sk: v[`${prefix}_S3_SECRET_KEY`]?.value, bucket: v[`${prefix}_S3_BUCKET`]?.value }
}
const audits = (action: string) => (t.ctx.audit.list({ projectId: P, limit: 500 }) as any[]).filter(a => a.action === action)

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  garage = startFakeGarage(ADMIN_TOKEN)
  t = await createTestContext({
    ENGINES: 's3', S3_ADMIN_URL: garage.url, S3_ADMIN_TOKEN: ADMIN_TOKEN, S3_ENDPOINT: garage.url,
    PUBLIC_S3_HOST: 'garage.internal', PUBLIC_S3_PORT: '3020', PUBLIC_S3_URL: 'https://files.example.test',
  })
  const g = t.gitlab
  g.addUser(DEV, 'dev3'); g.addUser(MAINT, 'maint3'); g.addUser(ADMIN, 'ops3'); g.addUser(OUTSIDER, 'luar3')
  g.addProject(P, 'lab/tim-s3'); g.addProject(OTHER, 'lab/tim-s3-lain')
  g.setMember(P, DEV, 30); g.setMember(P, MAINT, 40); g.setMember(OTHER, OUTSIDER, 40)
  g.addGroupMember('lab/devops', ADMIN)
  for (const u of [DEV, MAINT, ADMIN, OUTSIDER]) cookies[u] = await t.login(u)
})

afterAll(async () => {
  await t.close()
  garage.stop()
  // Env proses dipakai bersama file test lain: kembalikan supaya test engine database tidak ikut memakai s3
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]
})

describe('object storage (engine s3, Garage)', () => {
  test('/health memuat s3', async () => {
    expect((await t.call('GET', '/health')).data).toEqual({ ok: true, engines: { s3: 'up' } })
  })

  test('buat bucket: nama p<id>-<env>-<nama>, key Garage, quota keras, tanpa secret di respons', async () => {
    const r = await t.call('POST', `/api/projects/${P}/databases`, { cookie: cookies[DEV], body: { engine: 's3', environment: 'staging', name: 'files' } })
    expect(r.status).toBe(201)
    created.files = r.data
    const bucket = `p${P}-staging-files`
    expect(r.data).toMatchObject({ engine: 's3', status: 'ready', name: 'files',
      s3: { endpoint: 'garage.internal:3020', publicUrl: 'https://files.example.test', region: 'us-east-1', useSsl: false },
      connection: { host: 'garage.internal', port: 3020, database: bucket, connectionString: `http://garage.internal:3020/${bucket}` } })
    expect(r.data.connection.user).toMatch(/^GK[0-9a-f]+$/)
    const b = garage.bucket(bucket)!
    expect(b.quotas.maxSize).toBe(1024 * 1024 * 1024) // QUOTA_MAX_SIZE_MB bawaan
    // Key tenant read+write tanpa owner, plus key platform untuk backup
    expect(b.keys.find(k => k.accessKeyId === r.data.connection.user)?.permissions).toEqual({ read: true, write: true, owner: false })
    expect(b.keys.map(k => k.name).sort()).toEqual(['datadock-platform', bucket])
    const { sk } = credsOf(P, 'FILES')
    expect(JSON.stringify(r.data)).not.toContain(sk)
    const a = audits('database.create').find(x => x.target === `database:${r.data.id}`)
    expect(JSON.parse(a.detail)).toMatchObject({ engine: 's3', physical: bucket, accessKeyId: r.data.connection.user })
  })

  test('CI/CD variable <NAMA>_S3_*: scope environment, secret masked', async () => {
    const v = vars(P, 'FILES_S3_')
    expect(Object.keys(v).sort()).toEqual(['ACCESS_KEY', 'BUCKET', 'ENDPOINT', 'PUBLIC_URL', 'REGION', 'SECRET_KEY', 'USE_SSL'].map(k => `FILES_S3_${k}`))
    expect(Object.values(v).every(x => x.environment_scope === 'staging')).toBe(true)
    expect(v.FILES_S3_ENDPOINT.value).toBe('garage.internal:3020')
    expect(v.FILES_S3_PUBLIC_URL.value).toBe('https://files.example.test')
    expect(v.FILES_S3_BUCKET.value).toBe(`p${P}-staging-files`)
    expect(v.FILES_S3_ACCESS_KEY).toMatchObject({ value: created.files.connection.user, masked: false })
    expect(v.FILES_S3_SECRET_KEY.masked).toBe(true)
    expect(v.FILES_S3_SECRET_KEY.value).toMatch(/^[0-9a-f]{64}$/)
    expect(v.FILES_S3_USE_SSL.value).toBe('false')
    const reveal = await t.call('POST', `/api/databases/${created.files.id}/password/reveal`, { cookie: cookies[DEV] })
    expect(reveal.data.password).toBe(v.FILES_S3_SECRET_KEY.value)
  })

  test('nama: garis bawah jadi tanda hubung, akhiran _ ditolak, nama unik lintas engine', async () => {
    const ok = await t.call('POST', `/api/projects/${P}/databases`, { cookie: cookies[DEV], body: { engine: 's3', environment: 'staging', name: 'user_files' } })
    expect(ok.status).toBe(201)
    created.userFiles = ok.data
    expect(ok.data.connection.database).toBe(`p${P}-staging-user-files`)
    const bad = await t.call('POST', `/api/projects/${P}/databases`, { cookie: cookies[DEV], body: { engine: 's3', environment: 'staging', name: 'tmp_' } })
    expect(bad.status).toBe(400)
    const dup = await t.call('POST', `/api/projects/${P}/databases`, { cookie: cookies[DEV], body: { engine: 's3', environment: 'staging', name: 'files' } })
    expect(dup.status).toBe(409)
    // Engine database tidak aktif di instance ini
    expect((await t.call('POST', `/api/projects/${P}/databases`, { cookie: cookies[DEV], body: { engine: 'postgres', environment: 'staging', name: 'db' } })).status).toBe(400)
  })

  test('isolasi: key project A tidak bisa membaca, menulis, atau me-list bucket project B', async () => {
    const r = await t.call('POST', `/api/projects/${OTHER}/databases`, { cookie: cookies[OUTSIDER], body: { engine: 's3', environment: 'prod', name: 'files' } })
    expect(r.status).toBe(201)
    created.other = r.data
    const a = credsOf(P, 'FILES'), b = credsOf(OTHER, 'FILES')
    const ta = tenant(a.ak, a.sk), tb = tenant(b.ak, b.sk)
    expect((await ta.put(a.bucket, 'docs/a.txt')).status).toBe(200)
    expect((await ta.get(a.bucket, 'docs/a.txt')).status).toBe(200)
    expect((await tb.put(b.bucket, 'b.txt')).status).toBe(200)
    expect((await ta.get(b.bucket, 'b.txt')).status).toBe(403)
    expect((await ta.put(b.bucket, 'evil.txt')).status).toBe(403)
    expect(await ta.list(b.bucket)).toBe(403)
    expect(await tb.list(a.bucket)).toBe(403)
    // Secret salah ditolak
    expect((await tenant(a.ak, b.sk).get(a.bucket, 'docs/a.txt')).status).toBe(403)
    // Console dan penampil data tidak berlaku untuk bucket
    expect((await t.call('GET', `/api/databases/${created.files.id}/schema`, { cookie: cookies[DEV] })).status).toBe(400)
    expect((await t.call('POST', `/api/databases/${created.files.id}/console`, { cookie: cookies[DEV], body: { query: 'select 1' } })).status).toBe(400)
  })

  test('quota keras: perubahan quota project diterapkan ke batas bucket Garage', async () => {
    const q = await t.call('PUT', `/api/admin/projects/${P}/quota`, { cookie: cookies[ADMIN], body: { maxDatabases: 5, maxSizeMb: 1, maxConnections: 20 } })
    expect(q.status).toBe(200)
    expect(garage.bucket(`p${P}-staging-files`)!.quotas.maxSize).toBe(1024 * 1024)
    expect(garage.bucket(`p${P}-staging-user-files`)!.quotas.maxSize).toBe(1024 * 1024)
    expect(garage.bucket(`p${OTHER}-prod-files`)!.quotas.maxSize).toBe(1024 * 1024 * 1024)
    expect(audits('quota.bucket').length).toBe(2)
    const a = credsOf(P, 'FILES')
    const r = await tenant(a.ak, a.sk).put(a.bucket, 'big.bin', 2 * 1024 * 1024)
    expect(r.status).toBe(403)
    expect(r.text).toContain('quota')
    expect((await tenant(a.ak, a.sk).put(a.bucket, 'small.bin', 600 * 1024)).status).toBe(200)
  })

  test('quota total project: lewat batas → read_only (baca tetap bisa), rotasi menjaga mode, lalu pulih', async () => {
    const u = credsOf(P, 'USER_FILES')
    expect((await tenant(u.ak, u.sk).put(u.bucket, 'more.bin', 600 * 1024)).status).toBe(200)
    const r = await t.ctx.databases.enforceQuotas()
    expect(r.errors).toBe(0)
    expect(t.ctx.databases.get(created.files.id)!.status).toBe('read_only')
    expect(t.ctx.databases.get(created.userFiles.id)!.status).toBe('read_only')
    const a = credsOf(P, 'FILES')
    expect((await tenant(a.ak, a.sk).put(a.bucket, 'x.txt')).status).toBe(403)
    expect((await tenant(a.ak, a.sk).get(a.bucket, 'docs/a.txt')).status).toBe(200)

    // Rotasi saat read_only: key baru ikut read_only, key lama dicabut
    const rot = await t.call('POST', `/api/databases/${created.files.id}/password/rotate`, { cookie: cookies[MAINT] })
    expect(rot.status).toBe(200)
    const n = credsOf(P, 'FILES')
    expect(n.ak).not.toBe(a.ak)
    expect(rot.data.connection.user).toBe(n.ak)
    expect((await tenant(a.ak, a.sk).get(a.bucket, 'docs/a.txt')).status).toBe(403)
    expect((await tenant(n.ak, n.sk).get(n.bucket, 'docs/a.txt')).status).toBe(200)
    expect((await tenant(n.ak, n.sk).put(n.bucket, 'x.txt')).status).toBe(403)
    expect(garage.keysNamed(n.bucket!)).toEqual([n.ak!])
    const audit = audits('credential.rotate').find(x => x.target === `database:${created.files.id}` && x.result === 'ok')
    expect(JSON.parse(audit.detail)).toEqual({ accessKeyId: n.ak, revokedKey: a.ak })

    await t.call('PUT', `/api/admin/projects/${P}/quota`, { cookie: cookies[ADMIN], body: { maxDatabases: 5, maxSizeMb: 10, maxConnections: 20 } })
    await t.ctx.databases.enforceQuotas()
    expect(t.ctx.databases.get(created.files.id)!.status).toBe('ready')
    expect((await tenant(n.ak, n.sk).put(n.bucket, 'x.txt')).status).toBe(200)
    expect(t.ctx.databases.get(created.files.id)!.size_bytes).toBeGreaterThan(600 * 1024)
  })

  test('Developer tidak bisa rotasi atau hapus', async () => {
    expect((await t.call('POST', `/api/databases/${created.files.id}/password/rotate`, { cookie: cookies[DEV] })).status).toBe(403)
    expect((await t.call('DELETE', `/api/databases/${created.files.id}`, { cookie: cookies[DEV], body: { confirm: 'files' } })).status).toBe(403)
  })

  test('hapus: backup akhir tar.gz, bucket dikosongkan dan dihapus, key dicabut, CI variable dihapus', async () => {
    const bucket = `p${P}-staging-files`
    const { ak } = credsOf(P, 'FILES')
    expect((await t.call('DELETE', `/api/databases/${created.files.id}`, { cookie: cookies[MAINT], body: { confirm: 'salah' } })).status).toBe(400)
    const r = await t.call('DELETE', `/api/databases/${created.files.id}`, { cookie: cookies[MAINT], body: { confirm: 'files' } })
    expect(r.status).toBe(200)
    expect(garage.bucket(bucket)).toBeUndefined()
    expect(garage.keysNamed(bucket)).toEqual([])
    expect(vars(P, 'FILES_S3_')).toEqual({})
    expect(Object.keys(vars(P, 'USER_FILES_S3_')).length).toBe(7)
    const [backup] = t.ctx.backups.list(created.files.id) as any[]
    expect(backup).toMatchObject({ kind: 'final', status: 'ok' })
    const path = (t.ctx.db.query(`SELECT path FROM backups WHERE id = ?`).get(backup.id) as any).path
    expect(path).toEndWith('-final.tar.gz')
    expect(existsSync(path)).toBe(true)
    const p = Bun.spawnSync(['tar', '-tzf', '-'], { stdin: Bun.file(path) })
    const files = p.stdout.toString().split('\n').map(s => s.replace(/^\.\//, '')).filter(Boolean)
    expect(files).toContain('manifest.json')
    expect(files).toContain('objects/docs/a.txt')
    expect(files).toContain('objects/small.bin')
    const a = audits('database.delete').find(x => x.target === `database:${created.files.id}` && x.result === 'ok')
    expect(JSON.parse(a.detail)).toMatchObject({ physical: bucket, finalBackup: backup.id, revokedKey: ak })
  })

  test('Garage tidak terjangkau: provisioning gagal bersih, /health 503', async () => {
    garage.setDown(true)
    const r = await t.call('POST', `/api/projects/${P}/databases`, { cookie: cookies[DEV], body: { engine: 's3', environment: 'staging', name: 'later' } })
    expect(r.status).toBe(502)
    expect((await t.call('GET', '/health')).status).toBe(503)
    garage.setDown(false)
    const again = await t.call('POST', `/api/projects/${P}/databases`, { cookie: cookies[DEV], body: { engine: 's3', environment: 'staging', name: 'later' } })
    expect(again.status).toBe(201)
  })
})
