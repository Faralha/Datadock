// Uji bucket publik lewat host publik (proxy public-proxy → Garage [s3_web]): bucket + key sementara, website access
// dinyalakan, file terbaca tanpa tanda tangan, bucket lain tetap tertutup, URL presigned tetap jalan di host yang sama,
// website dimatikan → tertutup lagi. Bucket dan key uji dihapus. Dijalankan oleh check-public-web.sh.
// Env: ADMIN_URL, ADMIN_TOKEN, S3_URL (internal), WEB_URL (host publik atau http://127.0.0.1:3024).
import { objectPath, presign, s3fetch } from '../../control-plane/src/engines/sigv4.ts'

const { ADMIN_URL, ADMIN_TOKEN, S3_URL, WEB_URL } = process.env as Record<string, string>
const region = 'us-east-1'
const run = Date.now().toString(36)
const PUB = `tst-web-${run}-pub`, PRIV = `tst-web-${run}-priv`
let fail = 0
const result = (name: string, ok: boolean, info = '') => { console.log(`${ok ? 'LOLOS' : 'GAGAL'}  ${name}${info ? ` (${info})` : ''}`); if (!ok) fail++ }
const admin = async (method: string, ep: string, body?: unknown) => {
  const r = await fetch(`${ADMIN_URL}/v2/${ep}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  if (!r.ok) throw new Error(`${ep}: ${r.status} ${await r.text()}`)
  return r.status === 200 ? r.json().catch(() => null) : null
}
const website = (id: string, enabled: boolean) => admin('POST', `UpdateBucket?id=${id}`,
  { websiteAccess: enabled ? { enabled: true, indexDocument: 'index.html', errorDocument: null } : { enabled: false } })
// Cache Cloudflare dilewati dengan query unik (Garage web mengabaikan query)
const anon = (bucket: string, key: string) => fetch(`${WEB_URL}${objectPath(bucket, key).replace(/%2F/g, '/')}?nocache=${Date.now()}`)

const buckets: any[] = []
let k: any
const KEY = 'img/logo publik.txt', BODY = `publik ${new Date().toISOString()}`
try {
  for (const name of [PUB, PRIV]) buckets.push(await admin('POST', 'CreateBucket', { globalAlias: name }))
  k = await admin('POST', 'CreateKey', { name: `tst-web-${run}` })
  for (const b of buckets) await admin('POST', 'AllowBucketKey', { bucketId: b.id, accessKeyId: k.accessKeyId, permissions: { read: true, write: true, owner: false } })
  const cred = { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey }
  for (const name of [PUB, PRIV]) {
    const r = await s3fetch(S3_URL, region, cred, 'PUT', objectPath(name, KEY), {}, BODY)
    if (r.status !== 200) throw new Error(`upload ${name}: ${r.status}`)
  }

  let r = await anon(PUB, KEY)
  result('bucket belum publik: tertutup', r.status === 404 || r.status === 403, `status=${r.status}`)
  await website(buckets[0].id, true)
  r = await anon(PUB, KEY)
  const text = await r.text()
  result('bucket publik: terbaca tanpa tanda tangan', r.status === 200 && text === BODY, `status=${r.status}`)
  result('header nosniff + CSP sandbox', r.headers.get('x-content-type-options') === 'nosniff' && r.headers.get('content-security-policy') === 'sandbox',
    `${r.headers.get('x-content-type-options')} / ${r.headers.get('content-security-policy')}`)
  r = await anon(PRIV, KEY)
  result('bucket lain tetap tertutup', r.status === 404 || r.status === 403, `status=${r.status}`)
  const put = await fetch(`${WEB_URL}/${PUB}/anon.txt`, { method: 'PUT', body: 'x' })
  result('tulis anonim ditolak', put.status === 403, `status=${put.status}`)
  const signed = await fetch(presign({ method: 'GET', base: WEB_URL, path: objectPath(PRIV, KEY), region, credential: cred, expires: 120 }))
  result('URL presigned (bucket privat) tetap jalan di host yang sama', signed.status === 200 && (await signed.text()) === BODY, `status=${signed.status}`)
  await website(buckets[0].id, false)
  r = await anon(PUB, KEY)
  result('website dimatikan: tertutup lagi', r.status === 404 || r.status === 403, `status=${r.status}`)
} catch (e: any) {
  result('persiapan/uji', false, e.message)
} finally {
  if (k) {
    const cred = { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey }
    for (const name of [PUB, PRIV]) await s3fetch(S3_URL, region, cred, 'DELETE', objectPath(name, KEY)).catch(() => {})
  }
  for (const b of buckets) await admin('POST', `DeleteBucket?id=${b.id}`).then(() => {}, e => result('hapus bucket uji', false, e.message))
  if (k) await admin('POST', `DeleteKey?id=${k.accessKeyId}`).then(() => {}, e => result('hapus key uji', false, e.message))
}
console.log(fail ? 'ADA YANG GAGAL' : 'SEMUA LOLOS')
process.exit(fail ? 1 : 0)
