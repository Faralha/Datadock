// Uji URL presigned lewat host publik (spike uji 3, sekarang dengan TLS lewat Cloudflare tunnel): bucket + key
// sementara, presigned PUT dan GET ditandatangani untuk PUBLIC_URL, dijalankan lewat host publik, lalu dibersihkan.
// Dijalankan oleh check-public.sh (butuh admin token). Env: ADMIN_URL, ADMIN_TOKEN, S3_URL (internal), PUBLIC_URL.
import { objectPath, presign as presignUrl, s3fetch } from '../../control-plane/src/engines/sigv4.ts'

const { ADMIN_URL, ADMIN_TOKEN, S3_URL, PUBLIC_URL } = process.env as Record<string, string>
const region = 'us-east-1'
const bucket = `tst-public-${Date.now().toString(36)}`
let fail = 0
const result = (name: string, ok: boolean, info = '') => { console.log(`${ok ? 'LOLOS' : 'GAGAL'}  ${name}${info ? ` (${info})` : ''}`); if (!ok) fail++ }
const admin = async (method: string, ep: string, body?: unknown) => {
  const r = await fetch(`${ADMIN_URL}/v2/${ep}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  if (!r.ok) throw new Error(`${ep}: ${r.status}`)
  return r.status === 200 ? r.json().catch(() => null) : null
}

// SigV4 query-string (presigned), seperti PresignedGetObject/PresignedPutObject minio-go
const presign = (method: string, base: string, path: string, cred: { id: string; secret: string }, expires = 300) =>
  presignUrl({ method, base, path, region, credential: { accessKeyId: cred.id, secretAccessKey: cred.secret }, expires })

let b: any, k: any
try {
  b = await admin('POST', 'CreateBucket', { globalAlias: bucket })
  k = await admin('POST', 'CreateKey', { name: bucket })
  await admin('POST', 'AllowBucketKey', { bucketId: b.id, accessKeyId: k.accessKeyId, permissions: { read: true, write: true, owner: false } })
  const cred = { id: k.accessKeyId, secret: k.secretAccessKey }
  const body = `presigned ${new Date().toISOString()}`
  const path = objectPath(bucket, 'dir/hello world.txt')

  const put = await fetch(presign('PUT', PUBLIC_URL, path, cred), { method: 'PUT', body })
  result('presigned PUT lewat host publik', put.status === 200, `status=${put.status}`)
  const get = await fetch(presign('GET', PUBLIC_URL, path, cred))
  const text = await get.text()
  result('presigned GET lewat host publik', get.status === 200 && text === body, `status=${get.status}`)
  const tampered = presign('GET', PUBLIC_URL, path, cred).replace(/X-Amz-Signature=./, m => m.slice(0, -1) + (m.endsWith('0') ? '1' : '0'))
  const bad = await fetch(tampered)
  result('tanda tangan diubah ditolak', bad.status === 403, `status=${bad.status}`)
  // URL yang ditandatangani untuk endpoint internal lalu dikirim ke host publik: Host berbeda → tanda tangan tidak cocok
  const wrongHost = new URL(presign('GET', S3_URL, path, cred))
  const pub = new URL(PUBLIC_URL)
  // Setter host tidak mengosongkan port lama bila host baru tanpa port, jadi port diset eksplisit
  wrongHost.protocol = pub.protocol; wrongHost.hostname = pub.hostname; wrongHost.port = pub.port
  const internal = await fetch(wrongHost)
  result('URL yang ditandatangani untuk host internal ditolak di host publik', internal.status === 403, `status=${internal.status}`)
} catch (e: any) {
  result('persiapan/uji', false, e.message)
} finally {
  // Bersihkan: objek (key sementara), bucket, key
  if (k && b) {
    const cred = { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey }
    await s3fetch(S3_URL, region, cred, 'DELETE', objectPath(bucket, 'dir/hello world.txt')).catch(() => {})
  }
  if (b) await admin('POST', `DeleteBucket?id=${b.id}`).then(() => {}, e => result('hapus bucket uji', false, e.message))
  if (k) await admin('POST', `DeleteKey?id=${k.accessKeyId}`).then(() => {}, e => result('hapus key uji', false, e.message))
}
console.log(fail ? 'ADA YANG GAGAL' : 'SEMUA LOLOS')
process.exit(fail ? 1 : 0)
