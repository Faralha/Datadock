// Garage palsu (HTTP) untuk test: Admin API v2 yang dipakai driver s3, plus subset S3 (list, put, get, delete) dengan
// verifikasi SigV4, izin read/write per (key, bucket), dan quota ukuran keras seperti Garage v2.5.0 (spike uji 2)
import { randomBytes } from 'node:crypto'
import { authorization, presign } from '../src/engines/sigv4.ts'

type Perms = { read: boolean; write: boolean; owner: boolean }
type Bucket = {
  id: string; alias: string; maxSize: number | null; objects: Map<string, Uint8Array<ArrayBuffer>>; perms: Map<string, Perms>
  website: boolean; cors: string | null
}
type Key = { id: string; name: string; secret: string }

export function startFakeGarage(adminToken: string, port = 0) {
  const buckets = new Map<string, Bucket>()
  const keys = new Map<string, Key>()
  let down = false

  const json = (data: unknown, status = 200) => new Response(data === null ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
  const err = (status: number, code: string, message: string) => json({ code, message, region: 'us-east-1' }, status)
  const xmlErr = (status: number, code: string, message = code) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`, { status })
  const byAlias = (alias: string) => [...buckets.values()].find(b => b.alias === alias)
  const bytes = (b: Bucket) => [...b.objects.values()].reduce((s, o) => s + o.length, 0)
  const info = (b: Bucket) => ({
    id: b.id, globalAliases: [b.alias], websiteAccess: b.website, objects: b.objects.size, bytes: bytes(b),
    // Seperti Garage: key yang semua izinnya dicabut tidak lagi terdaftar di bucket
    keys: [...b.perms].filter(([, p]) => p.read || p.write || p.owner)
      .map(([id, permissions]) => ({ accessKeyId: id, name: keys.get(id)?.name ?? '', permissions, bucketLocalAliases: [] })),
    quotas: { maxSize: b.maxSize, maxObjects: null },
  })

  async function adminApi(req: Request, url: URL) {
    if (req.headers.get('authorization') !== `Bearer ${adminToken}`) return err(403, 'Forbidden', 'Forbidden: Invalid authorization token')
    const ep = url.pathname.slice('/v2/'.length)
    const q = url.searchParams
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) as any : {}
    const bucketBy = () => (q.get('id') ? buckets.get(q.get('id')!) : byAlias(q.get('globalAlias') ?? ''))
    switch (ep) {
      case 'GetClusterHealth': return json({ status: 'healthy', knownNodes: 1, connectedNodes: 1, storageNodes: 1, storageNodesUp: 1 })
      case 'GetBucketInfo': { const b = bucketBy(); return b ? json(info(b)) : err(404, 'NoSuchBucket', 'Bucket not found') }
      case 'CreateBucket': {
        if (byAlias(body.globalAlias)) return err(409, 'BucketAlreadyExists', 'Bucket already exists')
        const b: Bucket = { id: randomBytes(32).toString('hex'), alias: body.globalAlias, maxSize: null, objects: new Map(), perms: new Map(),
          website: false, cors: null }
        buckets.set(b.id, b)
        return json(info(b))
      }
      case 'UpdateBucket': {
        const b = bucketBy()
        if (!b) return err(404, 'NoSuchBucket', 'Bucket not found')
        if (body.quotas) b.maxSize = body.quotas.maxSize ?? null
        if (body.websiteAccess) {
          // Seperti Garage: indexDocument wajib saat website dinyalakan
          if (body.websiteAccess.enabled && !body.websiteAccess.indexDocument) return err(400, 'InvalidRequest', 'indexDocument required')
          b.website = body.websiteAccess.enabled === true
        }
        return json(info(b))
      }
      case 'DeleteBucket': {
        const b = bucketBy()
        if (!b) return err(404, 'NoSuchBucket', 'Bucket not found')
        if (b.objects.size) return err(409, 'BucketNotEmpty', 'Bucket is not empty')
        buckets.delete(b.id)
        return json(null)
      }
      case 'CreateKey': {
        const k = { id: 'GK' + randomBytes(12).toString('hex'), name: body.name ?? '', secret: randomBytes(32).toString('hex') }
        keys.set(k.id, k)
        return json({ accessKeyId: k.id, name: k.name, secretAccessKey: k.secret, permissions: { createBucket: false }, buckets: [] })
      }
      case 'ListKeys': return json([...keys.values()].map(k => ({ id: k.id, name: k.name, expired: false })))
      case 'GetKeyInfo': {
        const k = keys.get(q.get('id') ?? '')
        if (!k) return err(404, 'NoSuchAccessKey', 'Access key not found')
        return json({ accessKeyId: k.id, name: k.name, secretAccessKey: q.get('showSecretKey') === 'true' ? k.secret : null })
      }
      case 'DeleteKey': {
        if (!keys.delete(q.get('id') ?? '')) return err(404, 'NoSuchAccessKey', 'Access key not found')
        for (const b of buckets.values()) b.perms.delete(q.get('id')!)
        return json(null)
      }
      case 'AllowBucketKey':
      case 'DenyBucketKey': {
        const b = buckets.get(body.bucketId)
        if (!b) return err(404, 'NoSuchBucket', 'Bucket not found')
        if (!keys.has(body.accessKeyId)) return err(404, 'NoSuchAccessKey', 'Access key not found')
        const p = b.perms.get(body.accessKeyId) ?? { read: false, write: false, owner: false }
        for (const f of ['read', 'write', 'owner'] as const) if (body.permissions?.[f]) p[f] = ep === 'AllowBucketKey'
        b.perms.set(body.accessKeyId, p)
        return json(info(b))
      }
    }
    return err(400, 'InvalidRequest', `endpoint tidak dikenal: ${ep}`)
  }

  // Tanda tangan dihitung ulang dengan secret key yang tersimpan; key tak dikenal/salah → 403.
  // URL presigned (X-Amz-Signature di query) diverifikasi dengan menandatangani ulang URL yang sama.
  function caller(req: Request, url: URL) {
    const sig = url.searchParams.get('X-Amz-Signature')
    if (sig) {
      const cm = /^([^/]+)\/\d{8}\/([^/]+)\/s3\/aws4_request$/.exec(url.searchParams.get('X-Amz-Credential') ?? '')
      const k = cm && keys.get(cm[1])
      const d = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(url.searchParams.get('X-Amz-Date') ?? '')
      if (!k || !d) return null
      const now = new Date(`${d[1]}-${d[2]}-${d[3]}T${d[4]}:${d[5]}:${d[6]}Z`)
      if (Date.now() > now.getTime() + Number(url.searchParams.get('X-Amz-Expires')) * 1000) return null
      const extra = Object.fromEntries([...url.searchParams].filter(([n]) => !n.startsWith('X-Amz-')))
      const expected = presign({ method: req.method, base: url.origin, path: url.pathname, region: cm[2], now, extra,
        credential: { accessKeyId: k.id, secretAccessKey: k.secret }, expires: Number(url.searchParams.get('X-Amz-Expires')) })
      return new URL(expected).searchParams.get('X-Amz-Signature') === sig ? k : null
    }
    const auth = req.headers.get('authorization') ?? ''
    const m = /Credential=([^/]+)\/\d{8}\/([^/]+)\/s3\/aws4_request/.exec(auth)
    const k = m && keys.get(m[1])
    if (!k) return null
    const expected = authorization({ method: req.method, url, amzDate: req.headers.get('x-amz-date') ?? '', region: m[2],
      credential: { accessKeyId: k.id, secretAccessKey: k.secret } })
    return expected === auth ? k : null
  }

  async function s3Api(req: Request, url: URL) {
    const k = caller(req, url)
    if (!k) return xmlErr(403, 'AccessDenied', 'Forbidden: invalid signature or key')
    const [, alias = '', ...rest] = url.pathname.split('/')
    const objectKey = decodeURIComponent(rest.join('/'))
    const b = byAlias(alias)
    if (!b) return xmlErr(404, 'NoSuchBucket')
    const p = b.perms.get(k.id)
    const deny = () => xmlErr(403, 'AccessDenied', 'Forbidden: Operation is not allowed for this key.')
    if (!objectKey) {
      // Konfigurasi bucket (CORS) hanya untuk key dengan izin owner, seperti Garage
      if (url.searchParams.has('cors')) {
        if (!p?.owner) return deny()
        if (req.method === 'PUT') { b.cors = await req.text(); return new Response(null, { status: 200 }) }
        return b.cors ? new Response(b.cors) : xmlErr(404, 'NoSuchCORSConfiguration')
      }
      if (req.method !== 'GET' || !p?.read) return deny()
      if (url.searchParams.has('uploads')) return new Response('<ListMultipartUploadsResult></ListMultipartUploadsResult>')
      const enc = url.searchParams.get('encoding-type') === 'url' ? encodeURIComponent : (s: string) => s
      const max = Number(url.searchParams.get('max-keys') ?? 1000)
      const prefix = url.searchParams.get('prefix') ?? '', delim = url.searchParams.get('delimiter') ?? ''
      // Entri (objek atau prefix bersama) urut leksikal, dimulai setelah continuation-token
      const entries = new Map<string, { key: string; size: number } | null>()
      for (const [key, v] of b.objects) {
        if (!key.startsWith(prefix)) continue
        const i = delim ? key.indexOf(delim, prefix.length) : -1
        if (i >= 0) entries.set(key.slice(0, i + delim.length), null)
        else entries.set(key, { key, size: v.length })
      }
      const after = url.searchParams.get('continuation-token') ?? ''
      const all = [...entries].sort(([a], [z]) => (a < z ? -1 : 1)).filter(([n]) => n > after)
      const page = all.slice(0, max), truncated = all.length > max
      return new Response(`<ListBucketResult><Name>${alias}</Name><Prefix>${enc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>` +
        `<IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${page.at(-1)![0]}</NextContinuationToken>` : ''}` +
        page.map(([n, o]) => (o ? `<Contents><Key>${enc(n)}</Key><LastModified>2026-11-05T00:00:00.000Z</LastModified><Size>${o.size}</Size></Contents>`
          : `<CommonPrefixes><Prefix>${enc(n)}</Prefix></CommonPrefixes>`)).join('') + '</ListBucketResult>')
    }
    if (req.method === 'GET') {
      if (!p?.read) return deny()
      const o = b.objects.get(objectKey)
      return o ? new Response(o) : xmlErr(404, 'NoSuchKey')
    }
    if (req.method === 'PUT') {
      if (!p?.write) return deny()
      const data = new Uint8Array(await req.arrayBuffer())
      const after = bytes(b) - (b.objects.get(objectKey)?.length ?? 0) + data.length
      if (b.maxSize !== null && after > b.maxSize) return xmlErr(403, 'AccessDenied', `Forbidden: Bucket size quota is reached, maximum total size of objects for this bucket: ${b.maxSize}.`)
      b.objects.set(objectKey, data)
      return new Response(null, { status: 200 })
    }
    if (req.method === 'DELETE') {
      if (!p?.write) return deny()
      if (url.searchParams.has('uploadId')) return new Response(null, { status: 204 })
      b.objects.delete(objectKey)
      return new Response(null, { status: 204 })
    }
    return xmlErr(405, 'MethodNotAllowed')
  }

  const server = Bun.serve({
    port,
    async fetch(req) {
      if (down) return new Response('garage down', { status: 503 })
      const url = new URL(req.url)
      return url.pathname.startsWith('/v2/') ? adminApi(req, url) : s3Api(req, url)
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    bucket(alias: string) {
      const b = byAlias(alias)
      return b && { ...info(b), objectKeys: [...b.objects.keys()] }
    },
    // Seperti endpoint [s3_web] Garage: baca tanpa tanda tangan, hanya bila website access bucket menyala
    publicGet(alias: string, key: string) {
      const b = byAlias(alias)
      const o = b?.website ? b.objects.get(key) : undefined
      return o ? new TextDecoder().decode(o) : null
    },
    cors(alias: string) { return byAlias(alias)?.cors ?? null },
    keysNamed(name: string) { return [...keys.values()].filter(k => k.name === name).map(k => k.id) },
    setDown(d: boolean) { down = d },
    stop() { server.stop(true) },
  }
}
export type FakeGarage = ReturnType<typeof startFakeGarage>
