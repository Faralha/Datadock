// AWS Signature V4 minimal untuk S3 (header Authorization, payload UNSIGNED-PAYLOAD). Cukup untuk panggilan control
// plane ke Garage (list, get, put, delete) tanpa dependensi SDK. Diverifikasi terhadap Garage v2.5.0 (test/garage.test.ts).
import { createHash, createHmac } from 'node:crypto'

export type S3Credential = { accessKeyId: string; secretAccessKey: string }

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex')
const hmac = (key: Buffer | string, s: string) => createHmac('sha256', key).update(s).digest()

// RFC 3986: encodeURIComponent masih membiarkan !'()*
export const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
// Path objek: key di-encode utuh (termasuk '/'), supaya segmen '..' di key tenant tidak dinormalisasi oleh URL
export const objectPath = (bucket: string, key: string) => `/${bucket}/${uriEncode(key)}`

// Nilai header Authorization untuk request ini. amzDate dalam format 20261030T153615Z.
export function authorization(o: {
  method: string; url: URL; amzDate: string; region: string; credential: S3Credential; service?: string
}) {
  const service = o.service ?? 's3'
  const day = o.amzDate.slice(0, 8)
  const scope = `${day}/${o.region}/${service}/aws4_request`
  // Canonical URI = path ter-decode yang di-encode ulang per segmen ('/' tetap), seperti S3 dan Garage, walau
  // request-nya mengirim '/' di key sebagai %2F (objectPath)
  const path = decodeURIComponent(o.url.pathname || '/').split('/').map(uriEncode).join('/')
  const query = [...o.url.searchParams].map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&')
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonical = [
    o.method, path, query,
    `host:${o.url.host}\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:${o.amzDate}\n`,
    signedHeaders, 'UNSIGNED-PAYLOAD',
  ].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', o.amzDate, scope, sha256hex(canonical)].join('\n')
  let key = hmac(`AWS4${o.credential.secretAccessKey}`, day)
  for (const part of [o.region, service, 'aws4_request']) key = hmac(key, part)
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${o.credential.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
}

export const amzDate = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

// URL presigned (SigV4 query-string, SignedHeaders=host, payload UNSIGNED), seperti PresignedGetObject/PutObject
// minio-go. base = host tempat URL dipakai (Host ikut ditandatangani). extra = parameter tambahan yang ikut
// ditandatangani, mis. response-content-disposition.
export function presign(o: {
  method: string; base: string; path: string; region: string; credential: S3Credential; expires: number
  extra?: Record<string, string>; now?: Date
}) {
  const url = new URL(o.base.replace(/\/$/, '') + o.path)
  const date = amzDate(o.now), day = date.slice(0, 8), scope = `${day}/${o.region}/s3/aws4_request`
  const q: Record<string, string> = {
    ...o.extra,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${o.credential.accessKeyId}/${scope}`, 'X-Amz-Date': date,
    'X-Amz-Expires': String(o.expires), 'X-Amz-SignedHeaders': 'host',
  }
  const query = Object.keys(q).sort().map(k => `${uriEncode(k)}=${uriEncode(q[k])}`).join('&')
  const canonicalPath = decodeURIComponent(url.pathname).split('/').map(uriEncode).join('/')
  const canonical = [o.method, canonicalPath, query, `host:${url.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256hex(canonical)].join('\n')
  let key = hmac(`AWS4${o.credential.secretAccessKey}`, day)
  for (const part of [o.region, 's3', 'aws4_request']) key = hmac(key, part)
  return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${createHmac('sha256', key).update(toSign).digest('hex')}`
}

// fetch bertanda tangan. path sudah ter-encode, query sebagai objek.
export function s3fetch(endpoint: string, region: string, credential: S3Credential, method: string, path: string,
  query: Record<string, string> = {}, body?: BodyInit) {
  const url = new URL(endpoint.replace(/\/$/, '') + path)
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  const date = amzDate()
  return fetch(url, {
    method, body,
    headers: {
      'x-amz-date': date, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      authorization: authorization({ method, url, amzDate: date, region, credential }),
    },
  })
}
