// Driver s3 terhadap Garage asli (v2.5.0). Opsional: jalan bila GARAGE_TEST_ADMIN_URL, GARAGE_TEST_ADMIN_TOKEN, dan
// GARAGE_TEST_S3_URL diisi (mis. container dxflrs/garage:v2.5.0 lokal, lihat DEPLOYMENT.md "Object storage").
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createS3Driver } from '../src/engines/s3.ts'
import type { Credential, EngineDriver } from '../src/engines/index.ts'
import { objectPath, s3fetch } from '../src/engines/sigv4.ts'

const env = { admin: process.env.GARAGE_TEST_ADMIN_URL, token: process.env.GARAGE_TEST_ADMIN_TOKEN, s3: process.env.GARAGE_TEST_S3_URL }

describe.skipIf(!env.admin)('driver s3 terhadap Garage asli', () => {
  let d: EngineDriver
  const run = Date.now().toString(36)
  const A = `tst-${run}-a`, B = `tst-${run}-b`
  let a: Credential, b: Credential
  const spec = (database: string) => ({ database, user: database, password: '', maxConnections: 0, timeoutS: 0, maxSizeBytes: 10 * 1024 * 1024 })
  const op = (c: Credential, method: string, bucket: string, key: string, size = 16) =>
    s3fetch(env.s3!, 'us-east-1', { accessKeyId: c.user, secretAccessKey: c.password }, method, objectPath(bucket, key), {},
      method === 'PUT' ? new Uint8Array(size).fill(98) : undefined).then(async r => { await r.arrayBuffer(); return r.status })

  beforeAll(() => {
    d = createS3Driver({ adminUrl: env.admin!, adminToken: env.token!, endpoint: env.s3!, region: 'us-east-1', platformKeyName: `datadock-platform-tst${run}` })
  })
  afterAll(async () => {
    for (const x of [A, B]) await d.deprovision(x, '').catch(() => {})
  })

  test('ping dan provision idempoten (key yang sama dipakai lagi)', async () => {
    await d.ping()
    a = (await d.provision(spec(A)))!
    expect(a.user).toMatch(/^GK[0-9a-f]+$/)
    expect((await d.provision(spec(A)))!).toEqual(a)
    b = (await d.provision(spec(B)))!
    expect(await d.tenantCanConnect(A, a.user, a.password)).toBe(true)
  })

  test('isolasi antar bucket', async () => {
    expect(await op(a, 'PUT', A, 'dir/a.txt')).toBe(200)
    expect(await op(b, 'PUT', B, 'b.txt')).toBe(200)
    expect(await op(a, 'GET', B, 'b.txt')).toBe(403)
    expect(await op(a, 'PUT', B, 'evil.txt')).toBe(403)
    expect(await d.tenantCanConnect(B, a.user, a.password)).toBe(false)
  })

  test('quota keras: upload melewati batas langsung ditolak', async () => {
    await d.setSizeLimit!(A, 1024 * 1024)
    expect(await op(a, 'PUT', A, 'big.bin', 2 * 1024 * 1024)).toBe(403)
    expect(await op(a, 'PUT', A, 'ok.bin', 100 * 1024)).toBe(200)
    expect(await d.sizeBytes(A)).toBeGreaterThan(100 * 1024)
  })

  test('mode read_only dan blocked, lalu pulih', async () => {
    await d.setWriteMode(A, a.user, 'read_only')
    expect(await op(a, 'GET', A, 'dir/a.txt')).toBe(200)
    expect(await op(a, 'PUT', A, 'x')).toBe(403)
    await d.setWriteMode(A, a.user, 'blocked')
    expect(await op(a, 'GET', A, 'dir/a.txt')).toBe(403)
    await d.setWriteMode(A, a.user, 'none')
    expect(await op(a, 'PUT', A, 'x')).toBe(200)
  })

  test('rotasi: key baru dengan mode yang sama, key lama dicabut', async () => {
    await d.setWriteMode(A, a.user, 'read_only')
    const n = (await d.rotatePassword(a.user, '', { database: A, mode: 'read_only' }))!
    expect(n.user).not.toBe(a.user)
    expect(await op(a, 'GET', A, 'dir/a.txt')).toBe(403)
    expect(await op(n, 'GET', A, 'dir/a.txt')).toBe(200)
    expect(await op(n, 'PUT', A, 'y')).toBe(403)
    await d.setWriteMode(A, n.user, 'none')
    a = n
  })

  test('backup tar.gz memuat semua objek, termasuk key yang tidak aman sebagai path', async () => {
    expect(await op(a, 'PUT', A, '../escape.txt')).toBe(200)
    expect(await op(a, 'PUT', A, 'spasi dan #tanda+.txt')).toBe(200)
    const file = join(mkdtempSync(join(tmpdir(), 'dd-s3-bk-')), 'a.tar.gz')
    await d.backup!(A, file)
    const files = Bun.spawnSync(['tar', '-tzf', '-'], { stdin: Bun.file(file) }).stdout.toString().split('\n').map(s => s.replace(/^\.\//, ''))
    expect(files).toContain('objects/dir/a.txt')
    expect(files).toContain('objects/spasi dan #tanda+.txt')
    expect(files.some(f => f.startsWith('unsafe/'))).toBe(true)
    const manifest = JSON.parse(Bun.spawnSync(['tar', '-xzOf', '-', './manifest.json'], { stdin: Bun.file(file) }).stdout.toString())
    expect(manifest.objects.map((o: any) => o.key).sort()).toEqual(['../escape.txt', 'dir/a.txt', 'ok.bin', 'spasi dan #tanda+.txt', 'x'].sort())
  })

  // GARAGE_TEST_WEB_URL (opsional): endpoint [s3_web] atau proxy publik, mis. http://127.0.0.1:3024 di server
  test('file browser dan bucket publik: list per folder, presign, CORS, website access', async () => {
    const o = d.objects!
    const ka = { accessKeyId: a.user, secretAccessKey: a.password }
    await o.put(A, ka, 'pub/', new Uint8Array(0))
    await o.put(A, ka, 'pub/logo a.png', 'PNG')
    const root = await o.list(A, ka, {})
    expect(root.folders).toEqual(expect.arrayContaining(['dir/', 'pub/', '../']))
    // encoding-type=url: '+' di key tetap '+', spasi tetap spasi
    expect(root.objects.map(x => x.key)).toEqual(expect.arrayContaining(['spasi dan #tanda+.txt', 'x']))
    const pub = await o.list(A, ka, { prefix: 'pub/' })
    expect(pub.objects.map(x => x.key)).toEqual(['pub/', 'pub/logo a.png'])
    expect(pub.objects[1].lastModified).toMatch(/^\d{4}-/)
    // Key bucket A tidak bisa me-list bucket B
    await expect(o.list(B, ka, {})).rejects.toThrow(/403/)

    const put = await fetch(o.presign(A, ka, { method: 'PUT', key: 'up/b.txt', expires: 60 }), { method: 'PUT', body: 'B' })
    expect(put.status).toBe(200)
    const get = await fetch(o.presign(A, ka, { method: 'GET', key: 'up/b.txt', expires: 60,
      extra: { 'response-content-disposition': 'attachment; filename="b.txt"' } }))
    expect([get.status, get.headers.get('content-disposition'), await get.text()]).toEqual([200, 'attachment; filename="b.txt"', 'B'])

    await o.ensureCors(A, ['https://db.example.test'])
    const pre = await fetch(`${env.s3}/${A}/up/c.txt`, { method: 'OPTIONS',
      headers: { origin: 'https://db.example.test', 'access-control-request-method': 'PUT' } })
    expect(pre.headers.get('access-control-allow-origin')).toBe('https://db.example.test')

    expect(await o.isPublic(A)).toBe(false)
    await o.setPublic(A, true)
    expect(await o.isPublic(A)).toBe(true)
    const web = process.env.GARAGE_TEST_WEB_URL
    if (web) {
      const r = await fetch(`${web}/${A}/pub/logo%20a.png`)
      expect([r.status, await r.text()]).toEqual([200, 'PNG'])
      expect((await fetch(`${web}/${B}/b.txt`)).status).toBe(404)
    }
    await o.setPublic(A, false)
    if (web) expect((await fetch(`${web}/${A}/pub/logo%20a.png`)).status).toBe(404)
    await o.setPublic(A, true)
    await o.remove(A, ka, 'up/b.txt')
    await o.remove(A, ka, 'up/tidak-ada.txt')
  })

  test('deprovision mengosongkan bucket berisi, menghapus bucket dan key; idempoten', async () => {
    await d.deprovision(A, a.user)
    await d.deprovision(A, a.user)
    expect(await d.tenantCanConnect(A, a.user, a.password)).toBe(false)
    await expect(d.sizeBytes(A)).rejects.toThrow()
  })
})
