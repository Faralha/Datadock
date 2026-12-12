// Object storage S3 multi-tenant di Garage (single node, bare-metal). Satu bucket + satu access key per resource,
// semua lewat Admin API v2 (HTTP + bearer token); lihat investigation/object-storage-spike.md uji 4.
// Garage membuat access key dan secret sendiri, jadi provision/rotasi mengembalikan credential.
// Key platform (izin read+write di tiap bucket) dipakai untuk backup dan mengosongkan bucket sebelum dihapus.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bucketIdent, type Credential, type EngineDriver, type ObjectStore, type TenantSpec, type WriteMode } from './types.ts'
import { objectPath, presign, s3fetch, type S3Credential } from './sigv4.ts'

export type S3DriverConfig = {
  adminUrl: string
  adminToken: string
  // Endpoint S3 yang dijangkau control plane (bisa berbeda dari endpoint yang dipakai aplikasi tenant)
  endpoint: string
  region: string
  // Nama key platform; instance dev/stage memakai nama berbeda supaya tidak berbagi key
  platformKeyName: string
}

type Perms = { read: boolean; write: boolean }
type BucketInfo = {
  id: string; globalAliases: string[]; bytes: number; objects: number; websiteAccess?: boolean
  keys: { accessKeyId: string; name: string; permissions: Perms & { owner: boolean } }[]
}
type KeyInfo = { accessKeyId: string; name: string; secretAccessKey?: string | null }

export class GarageError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

const PERMS: Record<WriteMode, Perms> = {
  none: { read: true, write: true },
  read_only: { read: true, write: false },
  blocked: { read: false, write: false },
}

// Key objek dari tenant aman dipakai sebagai path file di dalam arsip (dan sebagai key dari file browser)?
export const safeKey = (k: string) => !k.startsWith('/') && !k.endsWith('/') && !k.includes('\0') && !k.includes('\\')
  && k.split('/').every(s => s !== '' && s !== '.' && s !== '..')

export function createS3Driver(c: S3DriverConfig): EngineDriver {
  const base = c.adminUrl.replace(/\/$/, '') + '/v2/'

  async function admin<T = any>(method: 'GET' | 'POST', ep: string, body?: unknown): Promise<T> {
    const res = await fetch(base + ep, {
      method,
      headers: { authorization: `Bearer ${c.adminToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    let data: any = null
    try { data = text ? JSON.parse(text) : null } catch { data = { message: text } }
    if (!res.ok) throw new GarageError(res.status, data?.code ?? '', `garage ${ep.split('?')[0]}: ${res.status} ${data?.message ?? ''}`.trim())
    return data as T
  }
  const notFound = (e: unknown) => e instanceof GarageError && e.status === 404

  async function bucketInfo(bucket: string): Promise<BucketInfo | null> {
    try { return await admin('GET', `GetBucketInfo?globalAlias=${encodeURIComponent(bucketIdent(bucket))}`) }
    catch (e) { if (notFound(e)) return null; throw e }
  }
  async function requireBucket(bucket: string) {
    const b = await bucketInfo(bucket)
    if (!b) throw new Error(`bucket ${bucket} tidak ada`)
    return b
  }
  // Key tenant diberi nama sama dengan bucket supaya mudah diaudit; setelah rotasi pun namanya tetap
  async function keysNamed(name: string) {
    return (await admin<{ id: string; name: string }[]>('GET', 'ListKeys')).filter(k => k.name === name).map(k => k.id)
  }
  const keyWithSecret = (id: string) => admin<KeyInfo>('GET', `GetKeyInfo?id=${encodeURIComponent(id)}&showSecretKey=true`)
  const createKey = (name: string) => admin<KeyInfo>('POST', 'CreateKey', { name })
  async function deleteKey(id: string) {
    try { await admin('POST', `DeleteKey?id=${encodeURIComponent(id)}`) } catch (e) { if (!notFound(e)) throw e }
  }
  async function setPerms(bucketId: string, accessKeyId: string, p: Perms) {
    if (p.read || p.write) await admin('POST', 'AllowBucketKey', { bucketId, accessKeyId, permissions: { ...p, owner: false } })
    await admin('POST', 'DenyBucketKey', { bucketId, accessKeyId, permissions: { read: !p.read, write: !p.write, owner: true } })
  }

  let platform: Promise<S3Credential> | null = null
  function platformKey() {
    platform ??= (async () => {
      const [id] = await keysNamed(c.platformKeyName)
      const k = id ? await keyWithSecret(id) : await createKey(c.platformKeyName)
      if (!k.secretAccessKey) throw new Error('secret key platform tidak terbaca')
      return { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey }
    })().catch(e => { platform = null; throw e })
    return platform
  }
  async function platformS3(bucketId: string) {
    const p = await platformKey()
    await setPerms(bucketId, p.accessKeyId, PERMS.none)
    return (method: string, path: string, query: Record<string, string> = {}) =>
      s3fetch(c.endpoint, c.region, p, method, path, query)
  }

  type S3Call = Awaited<ReturnType<typeof platformS3>>
  const tag = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map(m => m[1])

  // ListObjectsV2 berhalaman; encoding-type=url supaya key tidak perlu di-unescape dari entitas XML
  async function* listObjects(call: S3Call, bucket: string) {
    let token: string | undefined
    do {
      const q: Record<string, string> = { 'list-type': '2', 'encoding-type': 'url', 'max-keys': '1000' }
      if (token) q['continuation-token'] = token
      const res = await call('GET', `/${bucket}`, q)
      const xml = await res.text()
      if (!res.ok) throw new Error(`ListObjectsV2 ${bucket}: ${res.status} ${xml.slice(0, 200)}`)
      for (const block of xml.split('<Contents>').slice(1)) {
        yield { key: decodeURIComponent(tag(block, 'Key')[0] ?? ''), size: Number(tag(block, 'Size')[0] ?? 0) }
      }
      token = tag(xml, 'IsTruncated')[0] === 'true' ? tag(xml, 'NextContinuationToken')[0] : undefined
    } while (token)
  }

  async function emptyBucket(b: BucketInfo, bucket: string) {
    const call = await platformS3(b.id)
    for await (const o of listObjects(call, bucket)) {
      const res = await call('DELETE', objectPath(bucket, o.key))
      if (!res.ok && res.status !== 404) throw new Error(`hapus objek ${o.key}: ${res.status}`)
    }
    // Upload multipart yang belum selesai juga membuat bucket dianggap berisi
    const res = await call('GET', `/${bucket}`, { uploads: '', 'encoding-type': 'url' })
    if (res.ok) {
      for (const block of (await res.text()).split('<Upload>').slice(1)) {
        const key = decodeURIComponent(tag(block, 'Key')[0] ?? ''), uploadId = tag(block, 'UploadId')[0]
        if (uploadId) await call('DELETE', objectPath(bucket, key), { uploadId })
      }
    }
  }

  const setWebsite = (id: string, enabled: boolean) => admin('POST', `UpdateBucket?id=${id}`,
    { websiteAccess: enabled ? { enabled: true, indexDocument: 'index.html', errorDocument: null } : { enabled: false } })

  // Operasi file browser memakai key bucket itu sendiri (credential tenant), bukan key platform: kesalahan di satu
  // bucket tidak bisa menyentuh bucket lain, dan izin read_only/blocked dari quota ikut berlaku.
  const tenantCall = (cred: S3Credential) => (method: string, path: string, query: Record<string, string> = {}, body?: BodyInit) =>
    s3fetch(c.endpoint, c.region, cred, method, path, query, body)
  const s3Error = async (res: Response, what: string) => {
    const xml = await res.text()
    const msg = tag(xml, 'Message')[0] ?? tag(xml, 'Code')[0] ?? xml.slice(0, 200)
    return new GarageError(res.status, tag(xml, 'Code')[0] ?? '', `${what}: ${res.status} ${msg}`.trim())
  }
  // encoding-type=url: key dan prefix di-escape seperti query string ('+' = spasi)
  const urlDecode = (s: string) => decodeURIComponent(s.replace(/\+/g, ' '))

  const objects: ObjectStore = {
    async setPublic(database, enabled) {
      await setWebsite((await requireBucket(database)).id, enabled)
    },

    async isPublic(database) {
      return (await requireBucket(database)).websiteAccess === true
    },

    // CORS hanya untuk origin web UI DataDock (upload presigned dari browser). PutBucketCors butuh izin owner, jadi key
    // platform diberi owner sebentar lalu dicabut lagi; key tenant tidak pernah owner.
    async ensureCors(database, origins) {
      const bucket = bucketIdent(database)
      const b = await requireBucket(bucket)
      const p = await platformKey()
      const xml = '<CORSConfiguration><CORSRule>' + origins.map(o => `<AllowedOrigin>${o}</AllowedOrigin>`).join('') +
        '<AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedMethod>HEAD</AllowedMethod>' +
        '<AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3600</MaxAgeSeconds></CORSRule></CORSConfiguration>'
      await admin('POST', 'AllowBucketKey', { bucketId: b.id, accessKeyId: p.accessKeyId, permissions: { read: true, write: true, owner: true } })
      try {
        const res = await s3fetch(c.endpoint, c.region, p, 'PUT', `/${bucket}`, { cors: '' }, xml)
        if (!res.ok) throw await s3Error(res, 'PutBucketCors')
        await res.arrayBuffer()
      } finally {
        await admin('POST', 'DenyBucketKey', { bucketId: b.id, accessKeyId: p.accessKeyId, permissions: { read: false, write: false, owner: true } })
      }
    },

    // Satu halaman isi "folder" (prefix + delimiter '/'): subfolder dan objek
    async list(database, cred, o) {
      const bucket = bucketIdent(database)
      const q: Record<string, string> = { 'list-type': '2', 'encoding-type': 'url', delimiter: '/', 'max-keys': String(o.max ?? 200) }
      if (o.prefix) q.prefix = o.prefix
      if (o.token) q['continuation-token'] = o.token
      const res = await tenantCall(cred)('GET', `/${bucket}`, q)
      if (!res.ok) throw await s3Error(res, 'ListObjectsV2')
      const xml = await res.text()
      const common = xml.split('<CommonPrefixes>').slice(1).map(b => urlDecode(tag(b, 'Prefix')[0] ?? ''))
      return {
        folders: common.filter(p => p && p !== o.prefix),
        objects: xml.split('<Contents>').slice(1).map(block => ({
          key: urlDecode(tag(block, 'Key')[0] ?? ''), size: Number(tag(block, 'Size')[0] ?? 0), lastModified: tag(block, 'LastModified')[0] ?? null,
        })),
        nextToken: tag(xml, 'IsTruncated')[0] === 'true' ? (tag(xml, 'NextContinuationToken')[0] ?? null) : null,
      }
    },

    async put(database, cred, key, body) {
      const res = await tenantCall(cred)('PUT', objectPath(bucketIdent(database), key), {}, body)
      if (!res.ok) throw await s3Error(res, 'PutObject')
      await res.arrayBuffer()
    },

    async remove(database, cred, key) {
      const res = await tenantCall(cred)('DELETE', objectPath(bucketIdent(database), key))
      if (!res.ok && res.status !== 404) throw await s3Error(res, 'DeleteObject')
      await res.arrayBuffer()
    },

    presign(database, cred, o) {
      return presign({ method: o.method, base: o.base ?? c.endpoint, path: objectPath(bucketIdent(database), o.key), region: c.region,
        credential: cred, expires: o.expires, extra: o.extra })
    },
  }

  return {
    engine: 's3',
    objects,

    async ping() {
      const h = await admin<{ status: string }>('GET', 'GetClusterHealth')
      if (h.status === 'unavailable') throw new Error('cluster garage unavailable')
    },

    async provision(t: TenantSpec): Promise<Credential> {
      const bucket = bucketIdent(t.database)
      let b = await bucketInfo(bucket)
      if (!b) {
        try { b = await admin<BucketInfo>('POST', 'CreateBucket', { globalAlias: bucket }) }
        catch (e) { if (!(e instanceof GarageError && e.status === 409)) throw e; b = await requireBucket(bucket) }
      }
      const [existing] = await keysNamed(bucket)
      const key = existing ? await keyWithSecret(existing) : await createKey(bucket)
      if (!key.secretAccessKey) throw new Error('secret key tidak terbaca')
      await setPerms(b.id, key.accessKeyId, PERMS.none)
      await setPerms(b.id, (await platformKey()).accessKeyId, PERMS.none)
      if (t.maxSizeBytes) await admin('POST', `UpdateBucket?id=${b.id}`, { quotas: { maxSize: t.maxSizeBytes, maxObjects: null } })
      return { user: key.accessKeyId, password: key.secretAccessKey }
    },

    // Bucket dikosongkan dulu (Garage menolak hapus bucket berisi); pemanggil sudah membuat backup akhir
    async deprovision(database, user) {
      const bucket = bucketIdent(database)
      const b = await bucketInfo(bucket)
      if (b) {
        // Akses publik dimatikan dulu supaya isi tidak tersaji selama bucket dikosongkan
        if (b.websiteAccess) await setWebsite(b.id, false)
        await emptyBucket(b, bucket)
        try { await admin('POST', `DeleteBucket?id=${b.id}`) } catch (e) { if (!notFound(e)) throw e }
      }
      const ids = new Set(await keysNamed(bucket))
      if (/^GK[0-9a-f]+$/.test(user)) ids.add(user)
      for (const id of ids) await deleteKey(id)
    },

    // Key baru dulu; key lama baru dicabut setelah key baru siap. Gagal di tengah → key baru dibuang, key lama tetap.
    async rotatePassword(user, _password, ctx): Promise<Credential> {
      const b = await requireBucket(ctx.database)
      const key = await createKey(ctx.database)
      try {
        if (!key.secretAccessKey) throw new Error('secret key tidak terbaca')
        await setPerms(b.id, key.accessKeyId, PERMS[ctx.mode])
        await deleteKey(user)
      } catch (e) {
        await deleteKey(key.accessKeyId).catch(() => {})
        throw e
      }
      return { user: key.accessKeyId, password: key.secretAccessKey }
    },

    async sizeBytes(database) {
      return Number((await requireBucket(database)).bytes ?? 0)
    },

    // Quota keras Garage sudah menolak upload yang melewati batas bucket; mode ini untuk quota total project
    async setWriteMode(database, user, mode: WriteMode) {
      await setPerms((await requireBucket(database)).id, user, PERMS[mode])
    },

    async setSizeLimit(database, bytes) {
      const b = await requireBucket(database)
      await admin('POST', `UpdateBucket?id=${b.id}`, { quotas: { maxSize: bytes, maxObjects: null } })
    },

    async tenantCanConnect(database, user, password) {
      try {
        const res = await s3fetch(c.endpoint, c.region, { accessKeyId: user, secretAccessKey: password }, 'GET',
          `/${bucketIdent(database)}`, { 'list-type': '2', 'max-keys': '1' })
        await res.arrayBuffer()
        return res.status === 200
      } catch {
        return false
      }
    },

    connectionString(host, port, database) {
      return `http://${host}:${port}/${database}`
    },

    // Mirror bucket ke direktori sementara lalu tar.gz. objects/<key> untuk key biasa; key yang tidak aman sebagai
    // path (mis. memuat '..') disimpan di unsafe/<n>. manifest.json memetakan file ke key aslinya.
    async backup(database, file) {
      const bucket = bucketIdent(database)
      const call = await platformS3((await requireBucket(bucket)).id)
      const dir = `${file}.d`
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(join(dir, 'objects'), { recursive: true })
      const manifest: { key: string; file: string; size: number }[] = []
      try {
        for await (const o of listObjects(call, bucket)) {
          const rel = safeKey(o.key) ? `objects/${o.key}` : `unsafe/${manifest.length}`
          const res = await call('GET', objectPath(bucket, o.key))
          if (!res.ok) throw new Error(`unduh ${o.key}: ${res.status}`)
          mkdirSync(dirname(join(dir, rel)), { recursive: true })
          await Bun.write(join(dir, rel), res)
          manifest.push({ key: o.key, file: rel, size: o.size })
        }
        writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ bucket, at: new Date().toISOString(), objects: manifest }, null, 1))
        // Arsip ditulis lewat stdout dari dalam direktori: tidak ada path absolut di argumen tar
        const p = Bun.spawn(['tar', '-czf', '-', '.'], { cwd: dir, stdout: Bun.file(file), stderr: 'pipe' })
        const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()])
        if (code !== 0) throw new Error(`tar exit ${code}: ${err.trim().split('\n').slice(-1)[0]}`)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },

    async close() {},
  }
}
