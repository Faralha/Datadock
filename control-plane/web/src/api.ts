// Klien API: same-origin, cookie sesi dikirim otomatis, error server jadi ApiError
export class ApiError extends Error {
  constructor(public status: number, message: string, public data: Record<string, unknown> = {}) { super(message) }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  })
  const text = await res.text()
  let data: any = null
  try { data = text ? JSON.parse(text) : null } catch { data = { error: text } }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`, data ?? {})
  return data as T
}

export type Role = 'developer' | 'maintainer'
// s3: object storage (bucket Garage); physical name = bucket, user = access key
export type Engine = 'postgres' | 'mariadb' | 'mongo' | 's3'
// /health hanya memuat engine yang diaktifkan di server (env ENGINES)
export type Health = { ok: boolean; engines: Partial<Record<Engine, 'up' | 'down'>> }
export const healthQuery = {
  queryKey: ['health'] as const,
  queryFn: async () => (await fetch('/health')).json() as Promise<Health>,
  retry: false,
}
// favorite dan lastVisitedAt milik user yang login (sidebar Favorit/Terbaru, pin di dashboard)
// contributed: user berkontribusi di project ini menurut GitLab (setahun terakhir, diperbarui tiap login)
export type MeProject = { id: number; path: string; name: string; role: Role; favorite: boolean; lastVisitedAt: string | null; contributed: boolean }
// appControl: tombol aplikasi platform deploy MCI aktif (APP_CONTROL); dozzleUrl: tautan log live, opsional
export type Me = {
  user: { id: number; username: string; name: string; isAdmin: boolean }; projects: MeProject[]; gitlabUrl: string
  appControl: boolean; dozzleUrl: string | null
}
export type DatabaseInfo = {
  id: string; projectId: number; engine: Engine; environment: string; name: string
  status: 'provisioning' | 'ready' | 'read_only' | 'blocked' | 'deleting'
  sizeBytes: number | null; sizeCheckedAt: string | null; createdAt: string
  // Database yang sudah ada di instance lalu diambil alih admin (bun src/adopt.ts); tidak bisa dihapus dari UI
  adopted: boolean
  // ciVariables: CI/CD variable DataDock dibuat; rotationLocked: rotasi password ditolak sampai admin membukanya
  ciVariables: boolean; rotationLocked: boolean
  connection: { host: string; port: number; database: string; user: string; passwordRotatedAt: string; connectionString: string } | null
  // Hanya engine s3: endpoint untuk aplikasi (host:port), host publik untuk URL presigned.
  // publicAccess: fitur bucket publik aktif di instance; publicBaseUrl hanya bila bucket ini publik (diakhiri '/')
  s3: {
    endpoint: string; publicUrl: string | null; region: string; useSsl: boolean
    publicAccess: boolean; public: boolean; publicBaseUrl: string | null; webBaseUrl: string | null
  } | null
}
// File browser (GET /api/databases/:id/objects)
export type ObjectEntry = { key: string; size: number; lastModified: string | null }
export type ObjectPage = { prefix: string; folders: string[]; objects: ObjectEntry[]; nextToken: string | null }
// Batas unggah dari UI (Cloudflare Free menolak body > 100 MB); sama dengan UPLOAD_MAX_BYTES di server
export const UPLOAD_MAX_BYTES = 95 * 1024 * 1024
// URL publik satu objek: segmen key di-encode, '/' tetap
export const publicObjectUrl = (base: string, key: string) => base + key.split('/').map(encodeURIComponent).join('/')
// GET /api/projects: ringkasan semua project user dalam satu request
export type BotToken =
  | { ok: true; name: string; scopes: string[]; expiresAt: string | null; active: boolean; daysLeft: number | null }
  | { ok: false; error: string }
export const BOT_TOKEN_WARN_DAYS = 30

export type ProjectSummary = MeProject & {
  databases: number; maxDatabases: number; sizeBytes: number; limited: number; engines: Engine[]
}
// GET /api/databases: semua database di project user (tanpa credential), untuk tampilan per engine
export type DatabaseItem = Pick<DatabaseInfo, 'id' | 'projectId' | 'engine' | 'environment' | 'name' | 'status' | 'sizeBytes' | 'adopted' | 'createdAt'>
export type ProjectDetail = {
  project: { id: number; path: string; name: string }; role: Role
  quota: { maxDatabases: number; maxSizeMb: number; maxConnections: number }
  usage: { databases: number; sizeBytes: number }
  databases: DatabaseInfo[]
}

export const ENGINE_LABEL: Record<Engine, string> = { postgres: 'PostgreSQL', mariadb: 'MariaDB', mongo: 'MongoDB', s3: 'Object storage' }

export function formatBytes(n: number | string | null | undefined) {
  if (n === null || n === undefined) return '—'
  let v = Number(n)
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

// Waktu dari server dalam UTC ("YYYY-MM-DD HH:MM:SS" atau ISO); ditampilkan dalam zona lokal
export function formatTime(s: string | null | undefined) {
  if (!s) return '—'
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z')
  return d.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })
}

// Aplikasi di platform deploy MCI (GET /api/projects/:id/apps). onboarded: pipeline branch sudah memakai component MCI.
export type AppAction = 'status' | 'logs' | 'restart' | 'start' | 'stop'
export type AppEnvironment = {
  name: 'staging' | 'prod'; ref: string; onboarded: boolean
  pipeline: { id: number; sha: string } | null
  deploy: { status: string; finishedAt: string | null; webUrl: string } | null
  actions: Record<AppAction, boolean>; activeActionId: string | null
}
// Satu klik tombol = satu job GitLab. phase waiting = menunggu aksi lain di repo yang sama (lock engine).
export type AppActionView = {
  id: string; environment: string; action: AppAction; jobUrl: string; requestedBy: string | null; createdAt: string
  phase: 'queued' | 'waiting' | 'running' | 'success' | 'failed' | 'canceled'; done: boolean
  message: string; detail: string | null; stage: string | null
  queuedSeconds: number | null; durationSeconds: number | null; output: string | null
}
