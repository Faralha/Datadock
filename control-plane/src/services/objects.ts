// File browser dan bucket publik untuk engine s3 (brief s3-bucket-publik-dan-file-browser).
// Semua operasi objek memakai access key bucket itu sendiri (tersimpan terenkripsi), bukan admin token Garage.
// Unggah dan unduh tidak lewat control plane: browser memakai URL presigned berumur pendek ke host publik S3
// (PUBLIC_S3_URL), jadi file besar tidak membebani container DataDock.
import type { Db } from '../db.ts'
import type { Audit, Actor } from '../audit.ts'
import type { Cipher } from '../crypto.ts'
import type { Config } from '../config.ts'
import { engineConfig } from '../config.ts'
import type { Engines, ObjectStore, S3Key } from '../engines/index.ts'
import { engineDriver } from '../engines/index.ts'
import { GarageError, safeKey } from '../engines/s3.ts'
import { HttpError, type DatabaseRow, type DatabaseService } from './databases.ts'
import type { CiVariableService } from './ci-variables.ts'

const MIB = 1024 * 1024
// Cloudflare paket Free menolak body > 100 MB; unggahan lebih besar lewat aplikasi atau tool S3
export const UPLOAD_MAX_BYTES = 95 * MIB
const UPLOAD_TTL_S = 15 * 60
const DOWNLOAD_TTL_S = 5 * 60
const DELETE_MAX = 100

const keyBytes = (k: string) => new TextEncoder().encode(k).length
// Key yang boleh dibuat dari UI: tanpa segmen kosong, '.', '..', backslash, atau NUL (lihat safeKey)
function newKey(key: unknown, folder = false) {
  if (typeof key !== 'string' || !key || keyBytes(key) > 1024) throw new HttpError(400, 'nama file tidak valid (1–1024 byte)')
  const body = folder ? key.replace(/\/$/, '') : key
  if ((folder && !key.endsWith('/')) || !safeKey(body))
    throw new HttpError(400, 'nama tidak valid: tanpa "/" di awal/akhir, "//", ".", "..", atau "\\"')
  return key
}
// Key yang sudah ada (dari daftar) boleh bentuk apa pun yang diterima S3
function existingKey(key: unknown) {
  if (typeof key !== 'string' || !key || keyBytes(key) > 1024 || key.includes('\0')) throw new HttpError(400, 'key tidak valid')
  return key
}
function prefixOf(p: unknown) {
  if (p === undefined || p === null || p === '') return ''
  return newKey(String(p), true)
}

export function createObjectService(deps: {
  db: Db; audit: Audit; cipher: Cipher; cfg: Config; engines: Engines; databases: DatabaseService; ci: CiVariableService
}) {
  const { db, audit, cipher, cfg, engines, databases, ci } = deps
  const corsDone = new Set<string>()
  const uiOrigin = new URL(cfg.publicUrl).origin

  function store(): ObjectStore {
    const s = engineDriver(engines, 's3').objects
    if (!s) throw new HttpError(400, 'engine s3 tidak mendukung file browser')
    return s
  }
  function bucketOf(row: DatabaseRow) {
    if (row.engine !== 's3') throw new HttpError(400, 'hanya untuk object storage')
    return row.physical_name
  }
  function key(row: DatabaseRow): S3Key {
    const c = db.query(`SELECT db_user, password_enc FROM credentials WHERE database_id = ?`).get(row.id) as
      { db_user: string; password_enc: string } | null
    if (!c) throw new HttpError(404, 'credential tidak ditemukan')
    return { accessKeyId: c.db_user, secretAccessKey: cipher.decrypt(c.password_enc) }
  }
  // Host yang dipakai browser untuk URL presigned
  const presignBase = () => {
    const s3 = engineConfig(cfg, 's3').s3!
    return s3.publicUrl ?? s3.endpoint
  }
  function readable(row: DatabaseRow) {
    if (row.status === 'blocked') throw new HttpError(409, 'bucket diblokir karena quota project jauh terlampaui')
    if (!['ready', 'read_only'].includes(row.status)) throw new HttpError(409, `bucket berstatus ${row.status}`)
  }
  function writable(row: DatabaseRow) {
    readable(row)
    if (row.status === 'read_only') throw new HttpError(409, 'bucket hanya bisa dibaca: penyimpanan project melewati quota')
  }
  // Pesan Garage diterjemahkan supaya bisa dimengerti di UI
  function garageFailure(e: unknown, what: string): never {
    if (e instanceof HttpError) throw e
    const msg = e instanceof Error ? e.message : String(e)
    if (/quota/i.test(msg)) throw new HttpError(409, 'quota bucket penuh: hapus file yang tidak perlu atau minta admin menaikkan quota')
    if (e instanceof GarageError && e.status === 403) throw new HttpError(409, `${what} ditolak Garage (key bucket tidak punya izin)`)
    throw new HttpError(502, `${what} gagal: ${msg}`)
  }

  return {
    async list(row: DatabaseRow, q: { prefix?: unknown; token?: unknown }) {
      readable(row)
      const prefix = prefixOf(q.prefix)
      const token = typeof q.token === 'string' && q.token ? q.token : undefined
      try {
        return { prefix, ...(await store().list(bucketOf(row), key(row), { prefix, token, max: 200 })) }
      } catch (e) { garageFailure(e, 'daftar file') }
    },

    // URL presigned PUT. Audit dicatat saat izin unggah diberikan (unggahannya sendiri terjadi di browser → Garage).
    async uploadUrl(actor: Actor, row: DatabaseRow, b: { key?: unknown; size?: unknown }, ip: string | null) {
      writable(row)
      const k = newKey(b.key)
      const size = Number(b.size)
      if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(400, 'ukuran file tidak valid')
      if (size > UPLOAD_MAX_BYTES)
        throw new HttpError(413, `file lebih dari ${UPLOAD_MAX_BYTES / MIB} MB tidak bisa diunggah lewat DataDock; pakai aplikasi atau tool S3 (aws-cli, rclone) ke endpoint internal`)
      const bucket = bucketOf(row)
      const quota = databases.quotaOf(row.project_id)
      if (quota) {
        let live = row.size_bytes ?? 0
        try { live = await engineDriver(engines, 's3').sizeBytes(bucket) } catch {}
        const used = databases.usage(row.project_id).size - (row.size_bytes ?? 0) + live
        if (used + size > quota.max_size_mb * MIB)
          throw new HttpError(409, `quota penuh: ${Math.round(used / MIB)} dari ${quota.max_size_mb} MB terpakai, file ${Math.ceil(size / MIB)} MB tidak muat`)
      }
      try {
        if (!corsDone.has(bucket)) {
          await store().ensureCors(bucket, [uiOrigin])
          corsDone.add(bucket)
        }
      } catch (e) { garageFailure(e, 'pemasangan CORS bucket') }
      const url = store().presign(bucket, key(row), { method: 'PUT', key: k, expires: UPLOAD_TTL_S, base: presignBase() })
      audit.log({ actor, action: 'object.upload', target: `database:${row.id}`, projectId: row.project_id, result: 'ok', ip,
        detail: { bucket, key: k, size } })
      return { url, method: 'PUT', expiresIn: UPLOAD_TTL_S }
    },

    downloadUrl(row: DatabaseRow, q: { key?: unknown }) {
      readable(row)
      const k = existingKey(q.key)
      const name = k.split('/').filter(Boolean).pop() ?? 'file'
      const url = store().presign(bucketOf(row), key(row), {
        method: 'GET', key: k, expires: DOWNLOAD_TTL_S, base: presignBase(),
        extra: { 'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` },
      })
      return { url, expiresIn: DOWNLOAD_TTL_S }
    },

    // Folder = objek kosong berakhiran '/' (konvensi konsol S3), supaya terlihat walau belum berisi
    async createFolder(actor: Actor, row: DatabaseRow, b: { key?: unknown }, ip: string | null) {
      writable(row)
      const k = newKey(b.key, true)
      try { await store().put(bucketOf(row), key(row), k, new Uint8Array(0)) } catch (e) { garageFailure(e, 'buat folder') }
      audit.log({ actor, action: 'object.folder', target: `database:${row.id}`, projectId: row.project_id, result: 'ok', ip,
        detail: { bucket: row.physical_name, key: k } })
      return { key: k }
    },

    async remove(actor: Actor, row: DatabaseRow, b: { keys?: unknown }, ip: string | null) {
      writable(row)
      if (!Array.isArray(b.keys) || !b.keys.length || b.keys.length > DELETE_MAX) throw new HttpError(400, `keys: 1–${DELETE_MAX} key`)
      const keys = [...new Set(b.keys.map(existingKey))]
      const cred = key(row), bucket = bucketOf(row)
      const failed: { key: string; error: string }[] = []
      for (const k of keys) {
        try { await store().remove(bucket, cred, k) } catch (e: any) { failed.push({ key: k, error: e.message }) }
      }
      audit.log({ actor, action: 'object.delete', target: `database:${row.id}`, projectId: row.project_id, result: failed.length ? 'error' : 'ok', ip,
        detail: { bucket, count: keys.length - failed.length, keys: keys.slice(0, 50), ...(failed.length && { failed: failed.slice(0, 10) }) } })
      return { deleted: keys.length - failed.length, failed }
    },

    // Website access Garage = seluruh isi bucket terbaca tanpa tanda tangan. Hanya Maintainer (dicek di app.ts).
    async setPublic(actor: Actor, row: DatabaseRow, enabled: unknown, ip: string | null) {
      if (typeof enabled !== 'boolean') throw new HttpError(400, 'public harus true atau false')
      const bucket = bucketOf(row)
      if (!engineConfig(cfg, 's3').s3!.webUrl) throw new HttpError(404, 'bucket publik tidak aktif di instance ini (PUBLIC_S3_WEB_URL)')
      if (!['ready', 'read_only', 'blocked'].includes(row.status)) throw new HttpError(409, `bucket berstatus ${row.status}`)
      const action = enabled ? 'bucket.public' : 'bucket.private'
      try {
        await store().setPublic(bucket, enabled)
      } catch (e: any) {
        audit.log({ actor, action, target: `database:${row.id}`, projectId: row.project_id, result: 'error', ip, detail: { bucket, error: e.message } })
        throw new HttpError(502, `gagal mengubah akses publik: ${e.message}`)
      }
      db.query(`UPDATE databases SET public = ? WHERE id = ?`).run(enabled ? 1 : 0, row.id)
      audit.log({ actor, action, target: `database:${row.id}`, projectId: row.project_id, result: 'ok', ip, detail: { bucket } })
      await ci.sync(databases.get(row.id)!).catch(e => console.error('sinkron CI gagal:', e))
      return databases.publicInfo(databases.get(row.id)!)
    },
  }
}
export type ObjectService = ReturnType<typeof createObjectService>
