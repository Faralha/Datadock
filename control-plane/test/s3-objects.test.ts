// Bucket publik dan file browser (engine s3) lewat HTTP API, terhadap Garage palsu + GitLab palsu.
// PUBLIC_S3_URL = alamat Garage palsu, supaya URL presigned yang dibuat DataDock bisa langsung dipakai test.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { createTestContext, randomProjectId } from './helpers.ts'
import { startFakeGarage, type FakeGarage } from './fake-garage.ts'

const ADMIN_TOKEN = 'garage-admin-token-test'
const ENV_KEYS = ['ENGINES', 'S3_ADMIN_URL', 'S3_ADMIN_TOKEN', 'S3_ENDPOINT', 'PUBLIC_S3_HOST', 'PUBLIC_S3_PORT', 'PUBLIC_S3_URL', 'PUBLIC_S3_WEB_URL']
const WEB = 'https://files.example.test'
let t: Awaited<ReturnType<typeof createTestContext>>
let garage: FakeGarage
const P = randomProjectId(), OTHER = P + 1
const DEV = 41, MAINT = 42, ADMIN = 44, OUTSIDER = 45
const cookies: Record<number, string> = {}
const saved: Record<string, string | undefined> = {}
let assets: any, other: any
const bucket = () => assets.connection.database as string
const vars = (pid: number, prefix: string) =>
  Object.fromEntries(t.gitlab.variables(pid).filter(v => v.key.startsWith(prefix)).map(v => [v.key, v.value]))
const audits = (action: string) => (t.ctx.audit.list({ projectId: P, limit: 500 }) as any[]).filter(a => a.action === action)
// audit.list: terbaru dulu
const as = (u: number) => ({
  get: (path: string) => t.call('GET', path, { cookie: cookies[u] }),
  post: (path: string, body: unknown) => t.call('POST', path, { cookie: cookies[u], body }),
  put: (path: string, body: unknown) => t.call('PUT', path, { cookie: cookies[u], body }),
})
async function upload(u: number, id: string, key: string, content: string) {
  const r = await as(u).post(`/api/databases/${id}/objects/upload`, { key, size: content.length })
  if (r.status !== 200) return { status: r.status, data: r.data }
  const res = await fetch(r.data.url, { method: 'PUT', body: content })
  return { status: res.status, data: await res.text(), url: r.data.url as string }
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  garage = startFakeGarage(ADMIN_TOKEN)
  t = await createTestContext({
    ENGINES: 's3', S3_ADMIN_URL: garage.url, S3_ADMIN_TOKEN: ADMIN_TOKEN, S3_ENDPOINT: garage.url,
    PUBLIC_S3_HOST: 'garage.internal', PUBLIC_S3_PORT: '3020', PUBLIC_S3_URL: garage.url, PUBLIC_S3_WEB_URL: WEB,
  })
  const g = t.gitlab
  g.addUser(DEV, 'dev4'); g.addUser(MAINT, 'maint4'); g.addUser(ADMIN, 'ops4'); g.addUser(OUTSIDER, 'luar4')
  g.addProject(P, 'lab/tim-files'); g.addProject(OTHER, 'lab/tim-files-lain')
  g.setMember(P, DEV, 30); g.setMember(P, MAINT, 40); g.setMember(OTHER, OUTSIDER, 40)
  g.addGroupMember('lab/devops', ADMIN)
  for (const u of [DEV, MAINT, ADMIN, OUTSIDER]) cookies[u] = await t.login(u)
  assets = (await as(DEV).post(`/api/projects/${P}/databases`, { engine: 's3', environment: 'prod', name: 'assets' })).data
  other = (await as(OUTSIDER).post(`/api/projects/${OTHER}/databases`, { engine: 's3', environment: 'prod', name: 'assets' })).data
})

afterAll(async () => {
  await t.close()
  garage.stop()
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]
})

describe('file browser', () => {
  test('CSP mengizinkan unggah ke host S3', async () => {
    const r = await as(DEV).get('/api/me')
    expect(r.headers.get('content-security-policy')).toContain(`connect-src 'self' ${new URL(garage.url).origin}`)
  })

  test('unggah lewat URL presigned (key bucket sendiri), CORS untuk origin UI, audit', async () => {
    const r = await upload(DEV, assets.id, 'img/logo a.png', 'PNGDATA')
    expect(r.status).toBe(200)
    expect(r.url).toStartWith(`${garage.url}/${bucket()}/img%2Flogo%20a.png?`)
    expect(r.url).toContain(`X-Amz-Credential=${assets.connection.user}%2F`)
    expect(garage.bucket(bucket())!.objectKeys).toContain('img/logo a.png')
    expect(garage.cors(bucket())).toContain('<AllowedOrigin>http://datadock.test</AllowedOrigin>')
    // Key platform hanya owner sementara untuk memasang CORS
    expect(garage.bucket(bucket())!.keys.every(k => !k.permissions.owner)).toBe(true)
    await upload(DEV, assets.id, 'index.html', '<h1>hi</h1>')
    await upload(MAINT, assets.id, 'img/b.png', 'B')
    const a = audits('object.upload').at(-1)
    expect(JSON.parse(a.detail)).toEqual({ bucket: bucket(), key: 'img/logo a.png', size: 7 })
    expect(a.actor_username).toBe('dev4')
  })

  test('daftar per folder: subfolder, objek, pagination', async () => {
    const root = await as(DEV).get(`/api/databases/${assets.id}/objects`)
    expect(root.status).toBe(200)
    expect(root.data).toMatchObject({ prefix: '', folders: ['img/'], nextToken: null })
    expect(root.data.objects.map((o: any) => o.key)).toEqual(['index.html'])
    const img = await as(DEV).get(`/api/databases/${assets.id}/objects?prefix=img%2F`)
    expect(img.data.objects.map((o: any) => [o.key, o.size])).toEqual([['img/b.png', 1], ['img/logo a.png', 7]])
    expect(img.data.objects[0].lastModified).toBeTruthy()
    expect((await as(DEV).get(`/api/databases/${assets.id}/objects?prefix=..%2F`)).status).toBe(400)
  })

  test('buat folder (objek kosong berakhiran /), nama tidak aman ditolak', async () => {
    const r = await as(DEV).post(`/api/databases/${assets.id}/objects/folder`, { key: 'docs/' })
    expect(r.status).toBe(201)
    expect((await as(DEV).get(`/api/databases/${assets.id}/objects`)).data.folders).toEqual(['docs/', 'img/'])
    for (const key of ['docs', '/x/', 'a//b/', '../x/']) expect((await as(DEV).post(`/api/databases/${assets.id}/objects/folder`, { key })).status).toBe(400)
    for (const key of ['../evil', 'a/../b', '/abs', 'dir/']) expect((await as(DEV).post(`/api/databases/${assets.id}/objects/upload`, { key, size: 1 })).status).toBe(400)
  })

  test('unduh: URL presigned GET dengan Content-Disposition attachment', async () => {
    const r = await as(DEV).get(`/api/databases/${assets.id}/objects/download?key=${encodeURIComponent('img/logo a.png')}`)
    expect(r.status).toBe(200)
    expect(r.data.url).toContain('response-content-disposition=attachment')
    const res = await fetch(r.data.url)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('PNGDATA')
  })

  test('batas ukuran dan quota dicek sebelum URL unggah dibuat', async () => {
    const big = await as(DEV).post(`/api/databases/${assets.id}/objects/upload`, { key: 'big.bin', size: 200 * 1024 * 1024 })
    expect(big.status).toBe(413)
    await t.call('PUT', `/api/admin/projects/${P}/quota`, { cookie: cookies[ADMIN], body: { maxDatabases: 5, maxSizeMb: 1, maxConnections: 20 } })
    const full = await as(DEV).post(`/api/databases/${assets.id}/objects/upload`, { key: 'mid.bin', size: 2 * 1024 * 1024 })
    expect(full.status).toBe(409)
    expect(full.data.error).toContain('quota penuh')
    await t.call('PUT', `/api/admin/projects/${P}/quota`, { cookie: cookies[ADMIN], body: { maxDatabases: 5, maxSizeMb: 1024, maxConnections: 20 } })
  })

  test('isolasi: anggota project lain tidak bisa melihat atau mengubah bucket ini', async () => {
    for (const path of [`/api/databases/${assets.id}/objects`, `/api/databases/${assets.id}/objects/download?key=index.html`])
      expect((await as(OUTSIDER).get(path)).status).toBe(404)
    expect((await as(OUTSIDER).post(`/api/databases/${assets.id}/objects/upload`, { key: 'x', size: 1 })).status).toBe(404)
    expect((await as(OUTSIDER).post(`/api/databases/${assets.id}/objects/delete`, { keys: ['index.html'] })).status).toBe(404)
    // URL presigned bucket ini memakai key bucket ini: tidak bisa diarahkan ke bucket lain
    const r = await as(DEV).post(`/api/databases/${assets.id}/objects/upload`, { key: 'x.txt', size: 1 })
    const res = await fetch(r.data.url.replace(`/${bucket()}/`, `/${other.connection.database}/`), { method: 'PUT', body: 'x' })
    expect(res.status).toBe(403)
  })

  test('hapus beberapa file sekaligus, tercatat di audit', async () => {
    const r = await as(DEV).post(`/api/databases/${assets.id}/objects/delete`, { keys: ['img/b.png', 'docs/', 'tidak-ada.txt'] })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ deleted: 3, failed: [] })
    expect(garage.bucket(bucket())!.objectKeys.sort()).toEqual(['img/logo a.png', 'index.html'])
    const a = audits('object.delete')[0]
    expect(JSON.parse(a.detail)).toMatchObject({ bucket: bucket(), count: 3 })
    expect((await as(DEV).post(`/api/databases/${assets.id}/objects/delete`, { keys: [] })).status).toBe(400)
  })

  test('bucket read_only (quota project): baca bisa, unggah/hapus ditolak dengan pesan jelas', async () => {
    t.ctx.db.query(`UPDATE databases SET status = 'read_only' WHERE id = ?`).run(assets.id)
    expect((await as(DEV).get(`/api/databases/${assets.id}/objects`)).status).toBe(200)
    const up = await as(DEV).post(`/api/databases/${assets.id}/objects/upload`, { key: 'y.txt', size: 1 })
    expect(up.status).toBe(409)
    expect(up.data.error).toContain('hanya bisa dibaca')
    expect((await as(DEV).post(`/api/databases/${assets.id}/objects/delete`, { keys: ['index.html'] })).status).toBe(409)
    t.ctx.db.query(`UPDATE databases SET status = 'ready' WHERE id = ?`).run(assets.id)
  })
})

describe('bucket publik', () => {
  test('default privat; Developer tidak bisa mengubah', async () => {
    expect(assets.s3).toMatchObject({ publicAccess: true, public: false, publicBaseUrl: null })
    const r = await as(DEV).put(`/api/databases/${assets.id}/public`, { public: true })
    expect(r.status).toBe(403)
    expect(garage.publicGet(bucket(), 'index.html')).toBeNull()
    expect(audits('bucket.public')[0].result).toBe('denied')
  })

  test('Maintainer menjadikan publik: website access Garage, audit, CI variable PUBLIC_BASE_URL', async () => {
    const r = await as(MAINT).put(`/api/databases/${assets.id}/public`, { public: true })
    expect(r.status).toBe(200)
    expect(r.data.s3).toMatchObject({ public: true, publicBaseUrl: `${WEB}/${bucket()}/` })
    expect(garage.bucket(bucket())!.websiteAccess).toBe(true)
    expect(garage.publicGet(bucket(), 'img/logo a.png')).toBe('PNGDATA')
    // Bucket lain (project lain) tetap privat
    expect(garage.publicGet(other.connection.database, 'index.html')).toBeNull()
    expect(audits('bucket.public')[0]).toMatchObject({ result: 'ok', actor_username: 'maint4' })
    expect(vars(P, 'ASSETS_S3_PUBLIC_BASE_URL')).toEqual({ ASSETS_S3_PUBLIC_BASE_URL: `${WEB}/${bucket()}/` })
    expect(t.gitlab.variables(P).find(v => v.key === 'ASSETS_S3_PUBLIC_BASE_URL')!.environment_scope).toBe('prod')
  })

  test('kembali privat: website mati, variable dihapus', async () => {
    const r = await as(MAINT).put(`/api/databases/${assets.id}/public`, { public: false })
    expect(r.status).toBe(200)
    expect(r.data.s3).toMatchObject({ public: false, publicBaseUrl: null })
    expect(garage.bucket(bucket())!.websiteAccess).toBe(false)
    expect(garage.publicGet(bucket(), 'index.html')).toBeNull()
    expect(vars(P, 'ASSETS_S3_PUBLIC_BASE_URL')).toEqual({})
    expect(Object.keys(vars(P, 'ASSETS_S3_')).length).toBe(7)
    expect(audits('bucket.private')[0].result).toBe('ok')
    expect((await as(MAINT).put(`/api/databases/${assets.id}/public`, { public: 'ya' })).status).toBe(400)
  })

  test('hapus bucket publik: website dimatikan, bucket dan variable hilang', async () => {
    await as(MAINT).put(`/api/databases/${assets.id}/public`, { public: true })
    const r = await t.call('DELETE', `/api/databases/${assets.id}`, { cookie: cookies[MAINT], body: { confirm: 'assets' } })
    expect(r.status).toBe(200)
    expect(garage.bucket(bucket())).toBeUndefined()
    expect(vars(P, 'ASSETS_S3_')).toEqual({})
  })
})
