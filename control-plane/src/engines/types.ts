// Engine database (SQL/dokumen) dan object storage S3 (Garage). Engine aktif dipilih lewat env ENGINES.
export const DB_ENGINES = ['postgres', 'mariadb', 'mongo'] as const
export const ENGINES = [...DB_ENGINES, 's3'] as const
export type DbEngine = (typeof DB_ENGINES)[number]
export type EngineName = (typeof ENGINES)[number]

// none = tulis normal; read_only = quota penuh; blocked = koneksi tenant ditolak total
export type WriteMode = 'none' | 'read_only' | 'blocked'

export type TenantSpec = {
  database: string
  user: string
  password: string
  maxConnections: number
  timeoutS: number
  // Batas keras ukuran (dipakai s3: quota bucket Garage)
  maxSizeBytes?: number
}

// Credential yang dibuat server (Garage membuat access key dan secret sendiri, tidak menerima dari luar)
export type Credential = { user: string; password: string }

export interface EngineDriver {
  readonly engine: EngineName
  ping(): Promise<void>
  // Idempoten: aman diulang setelah gagal di tengah jalan (OT-1). Engine yang membuat credential sendiri
  // mengembalikannya; engine lain memakai user/password dari spec.
  provision(t: TenantSpec): Promise<Credential | void>
  deprovision(database: string, user: string): Promise<void>
  // ctx dipakai s3: rotasi = key baru dengan izin sesuai mode, key lama dicabut
  rotatePassword(user: string, password: string, ctx: { database: string; mode: WriteMode }): Promise<Credential | void>
  sizeBytes(database: string): Promise<number>
  setWriteMode(database: string, user: string, mode: WriteMode): Promise<void>
  // Dipakai test isolasi (NFR-01) dan verifikasi provisioning
  tenantCanConnect(database: string, user: string, password: string): Promise<boolean>
  connectionString(host: string, port: number, database: string, user: string, password: string): string
  // Hanya engine dengan quota keras per resource (s3)
  setSizeLimit?(database: string, bytes: number): Promise<void>
  // Backup tanpa tool dump eksternal (s3: mirror bucket → tar.gz)
  backup?(database: string, file: string): Promise<void>
  // Hanya s3: bucket publik dan file browser
  objects?: ObjectStore
  close(): Promise<void>
}

export type S3Key = { accessKeyId: string; secretAccessKey: string }
export type ObjectEntry = { key: string; size: number; lastModified: string | null }

// Operasi bucket untuk file browser dan bucket publik (engine s3). Operasi objek memakai key bucket itu sendiri.
export interface ObjectStore {
  // Website access Garage: isi bucket bisa dibaca tanpa tanda tangan lewat endpoint [s3_web]
  setPublic(database: string, enabled: boolean): Promise<void>
  isPublic(database: string): Promise<boolean>
  // Aturan CORS untuk upload presigned dari browser (origin web UI DataDock)
  ensureCors(database: string, origins: string[]): Promise<void>
  list(database: string, cred: S3Key, o: { prefix?: string; token?: string; max?: number }):
    Promise<{ folders: string[]; objects: ObjectEntry[]; nextToken: string | null }>
  put(database: string, cred: S3Key, key: string, body: BodyInit): Promise<void>
  remove(database: string, cred: S3Key, key: string): Promise<void>
  // URL presigned untuk host base (default: endpoint control plane)
  presign(database: string, cred: S3Key, o: { method: 'GET' | 'PUT'; key: string; expires: number; base?: string; extra?: Record<string, string> }): string
}

// Identifier di-interpolasi ke SQL, jadi hanya terima nama yang dibentuk platform sendiri
const IDENT = /^[a-z][a-z0-9_]{0,62}$/
export function ident(name: string) {
  if (!IDENT.test(name)) throw new Error(`identifier tidak valid: ${name}`)
  return name
}

// Nama bucket S3: huruf kecil, angka, tanda hubung, 3–63 karakter, tidak diawali/diakhiri tanda hubung
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
export function bucketIdent(name: string) {
  if (!BUCKET.test(name)) throw new Error(`nama bucket tidak valid: ${name}`)
  return name
}
