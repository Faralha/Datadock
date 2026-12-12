import { useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation } from 'wouter'
import { toast } from 'sonner'
import { ChevronRight, Eye, EyeOff, KeyRound, RefreshCw, Table2, Archive, TriangleAlert, Ban, Lock, Globe } from 'lucide-react'
import { api, formatBytes, formatTime, type DatabaseInfo, type Role } from '@/api'
import {
  AdoptedBadge, ConfirmByName, CopyButton, Dot, EmptyState, EngineMark, ErrorAlert, Mono, PageHeader, StatusIndicator, engineLabel,
} from '@/components/common'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { ConsoleTab } from './Console.tsx'
import { DataViewer } from './DataViewer.tsx'
import { FilesTab } from './Files.tsx'
import { useMe } from '../App.tsx'
import { GroupCrumbs, parentOf } from '@/components/groups'

// Garis aktif menutup border bawah daftar tab (bawaan shadcn -5px membuat bar ikut menggulir)
const TAB = 'flex-none px-0.5 after:bottom-[-1px]!'

type Detail = DatabaseInfo & { role: Role; project: { id: number; path: string; name: string } }

function Section({ title, description, children, action }: { title: string; description?: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="rounded-xl border bg-card">
      <div className="flex items-start justify-between gap-4 border-b px-5 py-4">
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid items-center gap-1 border-b px-5 py-3 last:border-b-0 sm:grid-cols-[180px_1fr]">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="flex min-w-0 items-center gap-1">{children}</div>
    </div>
  )
}

function ConnectionTab({ db }: { db: Detail }) {
  const [secret, setSecret] = useState<{ password: string; connectionString: string } | null>(null)
  const reveal = useMutation({
    mutationFn: () => api<{ password: string; connectionString: string }>('POST', `/api/databases/${db.id}/password/reveal`),
    onSuccess: setSecret,
  })
  const vars = useQuery({ queryKey: ['ci', db.id], queryFn: () => api<any[]>('GET', `/api/databases/${db.id}/ci-variables`), enabled: db.ciVariables })
  const c = db.connection!
  const conn = secret?.connectionString ?? c.connectionString
  const s3 = db.s3

  return (
    <div className="space-y-6">
      {s3 ? (
      <Section title="Detail bucket" description="Klien S3 apa pun (minio-go, aws-sdk, rclone) dengan path-style. Bucket sudah dibuat; access key tidak boleh membuat bucket baru.">
        <Field label="Endpoint"><Mono className="truncate">{s3.endpoint}</Mono><CopyButton value={s3.endpoint} /></Field>
        <Field label="URL publik"><Mono className="truncate">{s3.publicUrl ?? '—'}</Mono>{s3.publicUrl && <CopyButton value={s3.publicUrl} />}</Field>
        <Field label="Region"><Mono>{s3.region}</Mono></Field>
        {s3.publicAccess && (
          <Field label="Akses publik">
            {s3.publicBaseUrl ? (
              <><Badge variant="outline" className="mr-2 shrink-0 gap-1 border-warning/40 font-normal text-warning"><Globe className="size-3" />Publik</Badge>
                <Mono className="truncate">{s3.publicBaseUrl}</Mono><CopyButton value={s3.publicBaseUrl} /></>
            ) : <span className="text-sm text-muted-foreground">Privat: hanya dengan access key atau URL presigned</span>}
          </Field>
        )}
        <Field label="Bucket"><Mono className="truncate">{c.database}</Mono><CopyButton value={c.database} /></Field>
        <Field label="Access key"><Mono className="truncate">{c.user}</Mono><CopyButton value={c.user} /></Field>
        <Field label="Secret key">
          <Mono className="truncate">{secret ? secret.password : '••••••••••••••••'}</Mono>
          {secret && <CopyButton value={secret.password} />}
          <Button variant="ghost" size="sm" className="ml-auto text-muted-foreground" disabled={reveal.isPending}
            onClick={() => (secret ? setSecret(null) : reveal.mutate())}>
            {secret ? <><EyeOff />Sembunyikan</> : <><Eye />Tampilkan</>}
          </Button>
        </Field>
        <div className="px-5 py-4">
          <p className="text-xs text-muted-foreground">
            Aplikasi memakai endpoint internal (tanpa SSL) untuk upload dan download; URL publik hanya untuk menandatangani URL presigned
            (region <Mono>{s3.region}</Mono>). Access key terakhir diganti {formatTime(c.passwordRotatedAt)}. Setiap kali secret ditampilkan,
            aksinya tercatat di audit log.
          </p>
          <ErrorAlert error={reveal.error} className="mt-3" />
        </div>
      </Section>
      ) : (
      <Section title="Detail koneksi" description="Dipakai aplikasi dan pipeline GitLab. Koneksi hanya diterima dari runner dan server aplikasi lab.">
        <Field label="Host"><Mono className="truncate">{c.host}</Mono><CopyButton value={c.host} /></Field>
        <Field label="Port"><Mono>{c.port}</Mono></Field>
        <Field label="Database"><Mono className="truncate">{c.database}</Mono><CopyButton value={c.database} /></Field>
        <Field label="User"><Mono className="truncate">{c.user}</Mono><CopyButton value={c.user} /></Field>
        <Field label="Password">
          <Mono className="truncate">{secret ? secret.password : '••••••••••••••••'}</Mono>
          {secret && <CopyButton value={secret.password} />}
          <Button variant="ghost" size="sm" className="ml-auto text-muted-foreground" disabled={reveal.isPending}
            onClick={() => (secret ? setSecret(null) : reveal.mutate())}>
            {secret ? <><EyeOff />Sembunyikan</> : <><Eye />Tampilkan</>}
          </Button>
        </Field>
        <div className="px-5 py-4">
          <div className="mb-2 text-sm text-muted-foreground">Connection string</div>
          <div className="flex items-center gap-1 rounded-lg border bg-muted/40 py-1 pr-1 pl-3">
            <Mono className="min-w-0 flex-1 truncate">{conn}</Mono>
            {secret && <CopyButton value={conn} />}
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            Password terakhir diganti {formatTime(c.passwordRotatedAt)}. Setiap kali password ditampilkan, aksinya tercatat di audit log.
          </p>
          <ErrorAlert error={reveal.error} className="mt-3" />
        </div>
      </Section>
      )}

      {!db.ciVariables ? (
        <Section title="CI/CD variable" description="Tidak dibuat untuk database ini: pipeline project memakai credential-nya sendiri.">
          <p className="p-5 text-sm text-muted-foreground">Database hasil adopsi tanpa CI/CD variable DataDock, supaya variable yang sudah dipakai pipeline tidak tertimpa.</p>
        </Section>
      ) : (
      <Section title="CI/CD variable" description={<>Terpasang di GitLab dengan scope <Mono>{db.environment}</Mono> dan diperbarui saat {s3 ? 'access key' : 'password'} dirotasi.</>}>
        {vars.isLoading ? <div className="p-5"><Skeleton className="h-24" /></div> : vars.error ? <div className="p-5"><ErrorAlert error={vars.error} /></div>
          : vars.data!.length === 0 ? <p className="p-5 text-sm text-muted-foreground">Belum ada variable.</p> : (
          <Table>
            <TableHeader><TableRow className="hover:bg-transparent"><TableHead className="pl-5">Key</TableHead><TableHead>Status</TableHead><TableHead className="pr-5 text-right">Disinkronkan</TableHead></TableRow></TableHeader>
            <TableBody>
              {vars.data!.map(v => (
                <TableRow key={v.key}>
                  <TableCell className="pl-5"><Mono>{v.key}</Mono></TableCell>
                  <TableCell>
                    {v.status === 'ok'
                      ? <span className="inline-flex items-center gap-1.5 text-xs"><Dot tone="ok" />Tersinkron</span>
                      : <span className="inline-flex items-center gap-1.5 text-xs text-destructive" title={v.last_error}><Dot tone="error" />Gagal, dicoba ulang otomatis</span>}
                  </TableCell>
                  <TableCell className="pr-5 text-right text-muted-foreground">{formatTime(v.synced_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
      )}
    </div>
  )
}

function SchemaTab({ db }: { db: Detail }) {
  const q = useQuery({ queryKey: ['schema', db.id], queryFn: () => api<any[]>('GET', `/api/databases/${db.id}/schema`) })
  const [viewing, setViewing] = useState<{ schema: string; name: string } | null>(null)
  const noun = db.engine === 'mongo' ? 'koleksi' : 'tabel'
  if (viewing) return <DataViewer dbId={db.id} engine={db.engine} table={viewing} onBack={() => setViewing(null)} />
  if (q.isLoading) return <Skeleton className="h-48" />
  if (q.error) return <ErrorAlert error={q.error} />
  if (!q.data!.length) return <EmptyState icon={<Table2 className="size-5" />} title={`Belum ada ${noun}`} description="Buat lewat tab Console atau dari aplikasimu." />
  return (
    <Section title={`${q.data!.length} ${noun}`} action={<Button variant="outline" size="sm" onClick={() => q.refetch()} disabled={q.isFetching}><RefreshCw className={q.isFetching ? 'animate-spin' : ''} />Muat ulang</Button>}>
      <div className="divide-y">
        {q.data!.map(t => (
          <Collapsible key={`${t.schema}.${t.name}`}>
            <div className="flex items-center gap-2 pr-3 hover:bg-muted/40">
              <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-3 py-3 pl-5 text-left">
                <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
                <Mono className="truncate font-medium">{db.engine === 'postgres' && t.schema !== 'public' ? `${t.schema}.` : ''}{t.name}</Mono>
                <Badge variant="secondary" className="font-normal">{t.type}</Badge>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                  {t.approx_rows === null ? 'baris belum dihitung' : `≈ ${Number(t.approx_rows).toLocaleString('id-ID')} baris`} · {formatBytes(t.size_bytes)}
                </span>
              </CollapsibleTrigger>
              <Button variant="outline" size="sm" onClick={() => setViewing({ schema: t.schema, name: t.name })}><Eye />Lihat data</Button>
            </div>
            <CollapsibleContent>
              <div className="bg-muted/30 px-5 pb-3 pl-12">
                <Table>
                  <TableHeader><TableRow className="hover:bg-transparent"><TableHead>Kolom</TableHead><TableHead>Tipe</TableHead><TableHead>Null</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {t.columns.map((c: any) => (
                      <TableRow key={c.name}><TableCell><Mono>{c.name}</Mono></TableCell><TableCell><Mono className="text-muted-foreground">{c.type}</Mono></TableCell><TableCell className="text-muted-foreground">{c.nullable ? 'ya' : 'tidak'}</TableCell></TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CollapsibleContent>
          </Collapsible>
        ))}
      </div>
    </Section>
  )
}

const BACKUP_KIND: Record<string, string> = { daily: 'Harian', final: 'Akhir', manual: 'Manual' }

function BackupsTab({ db }: { db: Detail }) {
  const q = useQuery({ queryKey: ['backups', db.id], queryFn: () => api<any[]>('GET', `/api/databases/${db.id}/backups`) })
  if (q.isLoading) return <Skeleton className="h-48" />
  if (q.error) return <ErrorAlert error={q.error} />
  if (!q.data!.length) return <EmptyState icon={<Archive className="size-5" />} title="Belum ada backup" description="Backup otomatis dibuat setiap hari pukul 02.00 WIB dan disimpan 7 hari." />
  return (
    <Section title="Backup" description="Otomatis setiap hari pukul 02.00 WIB, disimpan 7 hari. Untuk memulihkan data, Maintainer menghubungi admin platform.">
      <Table>
        <TableHeader><TableRow className="hover:bg-transparent"><TableHead className="pl-5">Waktu</TableHead><TableHead>Jenis</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Ukuran</TableHead><TableHead className="pr-5 text-right">Disimpan sampai</TableHead></TableRow></TableHeader>
        <TableBody>
          {q.data!.map(b => (
            <TableRow key={b.id}>
              <TableCell className="pl-5">{formatTime(b.started_at)}</TableCell>
              <TableCell>{BACKUP_KIND[b.kind] ?? b.kind}</TableCell>
              <TableCell>
                <span className="inline-flex items-center gap-1.5 text-xs" title={b.error ?? undefined}>
                  <Dot tone={b.status === 'ok' ? 'ok' : b.status === 'running' ? 'muted' : 'error'} />
                  {b.status === 'ok' ? 'Berhasil' : b.status === 'running' ? 'Berjalan' : 'Gagal'}
                </span>
              </TableCell>
              <TableCell className="text-right tabular-nums">{formatBytes(b.size_bytes)}</TableCell>
              <TableCell className="pr-5 text-right text-muted-foreground">{formatTime(b.expires_at)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Section>
  )
}

// Bucket publik = website access Garage: seluruh isi terbaca tanpa tanda tangan di <URL publik>/<bucket>/<key>
function PublicAccess({ db }: { db: Detail }) {
  const qc = useQueryClient()
  const [confirm, setConfirm] = useState(false)
  const s3 = db.s3!
  const set = useMutation({
    mutationFn: (pub: boolean) => api('PUT', `/api/databases/${db.id}/public`, { public: pub }),
    onSuccess: (_r, pub) => {
      setConfirm(false)
      qc.invalidateQueries({ queryKey: ['database', db.id] })
      qc.invalidateQueries({ queryKey: ['ci', db.id] })
      toast.success(pub ? 'Bucket sekarang publik' : 'Bucket kembali privat', {
        description: pub ? 'CI/CD variable PUBLIC_BASE_URL ditambahkan.' : 'URL publik langsung ditolak; salinan di cache Cloudflare hilang setelah kedaluwarsa.',
      })
    },
    onError: e => toast.error('Gagal mengubah akses publik', { description: e.message }),
  })
  const varName = `${db.name.toUpperCase()}_S3_PUBLIC_BASE_URL`
  const example = s3.webBaseUrl ?? ''

  return (
    <section className={`rounded-xl border bg-card ${s3.public ? 'border-warning/40' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Globe className="size-4" />Akses publik {s3.public && <Badge variant="outline" className="border-warning/40 font-normal text-warning">Publik</Badge>}</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {s3.public
              ? <>Seluruh isi bucket bisa dibaca siapa pun lewat <Mono className="text-foreground">{s3.publicBaseUrl}</Mono>&lt;key&gt;. CI/CD variable <Mono>{varName}</Mono> berisi URL dasar ini.</>
              : 'Privat: file hanya bisa dibaca dengan access key atau URL presigned. Jadikan publik untuk aset yang memang untuk umum (gambar produk, logo, dokumen publik).'}
          </p>
        </div>
        {s3.public
          ? <Button variant="outline" disabled={set.isPending} onClick={() => set.mutate(false)}>{set.isPending ? 'Menyimpan…' : 'Jadikan privat'}</Button>
          : <Button variant="outline" disabled={set.isPending} onClick={() => setConfirm(true)}><Globe />Jadikan publik</Button>}
      </div>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Jadikan {db.name} publik?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p><strong className="text-foreground">Seluruh isi bucket</strong>, termasuk file yang diunggah nanti, bisa dibaca siapa pun yang tahu URL-nya, tanpa login dan tanpa tanda tangan. Akses publik per folder atau per file tidak didukung; pakai bucket terpisah.</p>
                <p>Jangan jadikan publik bucket yang berisi data pengguna, dokumen pribadi, atau backup.</p>
                <p>URL file: <Mono className="text-foreground">{example}&lt;key&gt;</Mono>. Daftar isi bucket tidak ditampilkan dan penulisan tetap butuh access key. File publik bisa di-cache Cloudflare; mengembalikan ke privat langsung menutup akses di server, tetapi salinan cache baru hilang setelah kedaluwarsa atau di-purge.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ErrorAlert error={set.error} />
          <AlertDialogFooter>
            <AlertDialogCancel>Batal</AlertDialogCancel>
            <AlertDialogAction disabled={set.isPending} onClick={e => { e.preventDefault(); set.mutate(true) }}>
              {set.isPending ? 'Menyimpan…' : 'Ya, jadikan publik'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

function SettingsTab({ db }: { db: Detail }) {
  const qc = useQueryClient()
  const [, navigate] = useLocation()
  const isAdmin = useMe().data?.user.isAdmin ?? false
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmDetach, setConfirmDetach] = useState(false)
  const isS3 = db.engine === 's3'
  const noun = isS3 ? 'bucket' : 'database'
  const rotate = useMutation({
    mutationFn: () => api('POST', `/api/databases/${db.id}/password/rotate`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['database', db.id] })
      qc.invalidateQueries({ queryKey: ['ci', db.id] })
      toast.success(isS3 ? 'Access key dirotasi' : 'Password dirotasi', { description: 'CI/CD variable sudah diperbarui.' })
    },
    onError: e => toast.error('Rotasi gagal', { description: e.message }),
  })
  const remove = useMutation({
    mutationFn: () => api('DELETE', `/api/databases/${db.id}`, { confirm: db.name }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', db.projectId] })
      toast.success(`${isS3 ? 'Bucket' : 'Database'} ${db.name} dihapus`, { description: 'Backup terakhir disimpan 7 hari.' })
      navigate(`/projects/${db.projectId}`)
    },
  })
  const detach = useMutation({
    mutationFn: () => api('POST', `/api/databases/${db.id}/detach`, { confirm: db.name }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', db.projectId] })
      toast.success(`${db.name} dilepas dari DataDock`, { description: 'Database dan datanya tetap ada di server.' })
      navigate(`/projects/${db.projectId}`)
    },
  })
  const unlock = useMutation({
    mutationFn: () => api('POST', `/api/databases/${db.id}/rotation-lock`, { locked: false }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['database', db.id] })
      toast.success('Kunci rotasi dibuka')
    },
    onError: e => toast.error('Gagal membuka kunci', { description: e.message }),
  })
  if (db.role !== 'maintainer') {
    return <EmptyState icon={<KeyRound className="size-5" />} title="Khusus Maintainer" description={isS3
      ? 'Akses publik, rotasi access key, dan penghapusan bucket hanya bisa dilakukan Maintainer project.'
      : 'Rotasi password dan penghapusan database hanya bisa dilakukan Maintainer project.'} />
  }

  return (
    <div className="space-y-6">
      {isS3 && db.s3?.publicAccess && <PublicAccess db={db} />}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card px-5 py-4">
        <div>
          <h2 className="text-sm font-semibold">{isS3 ? 'Rotasi access key' : 'Rotasi password'}</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">{isS3
            ? 'Access key baru dibuat, key lama langsung dicabut, dan CI/CD variable diperbarui. Aplikasi yang memakai key lama perlu di-deploy ulang.'
            : 'Password lama langsung tidak berlaku dan CI/CD variable diperbarui. Aplikasi yang memakai password lama perlu di-deploy ulang.'}</p>
          {db.adopted && <p className="mt-1.5 text-sm text-amber-700 dark:text-amber-400">Database ini hasil adopsi: aplikasi lama yang menyimpan password sendiri, bukan dari CI/CD variable, akan berhenti tersambung.</p>}
          {db.rotationLocked && (
            <p className="mt-1.5 flex items-center gap-1.5 text-sm text-muted-foreground">
              <Lock className="size-3.5" />
              {isAdmin ? 'Rotasi dikunci supaya credential yang dipakai pipeline tidak berubah. Buka kunci bila aplikasi sudah siap.'
                : 'Rotasi dikunci supaya credential yang dipakai pipeline tidak berubah. Minta admin platform membuka kuncinya.'}
            </p>
          )}
        </div>
        {db.rotationLocked ? (
          isAdmin && <Button variant="outline" disabled={unlock.isPending} onClick={() => unlock.mutate()}><Lock />{unlock.isPending ? 'Membuka…' : 'Buka kunci'}</Button>
        ) : (
          <AlertDialog>
            <AlertDialogTrigger asChild><Button variant="outline" disabled={rotate.isPending}><KeyRound />{rotate.isPending ? 'Merotasi…' : 'Rotasi'}</Button></AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Rotasi {isS3 ? 'access key' : 'password'} {db.name}?</AlertDialogTitle>
                <AlertDialogDescription>
                  {isS3 ? 'Request dengan access key lama, termasuk URL presigned yang sudah dibagikan, akan ditolak sampai aplikasi memakai key baru.'
                    : 'Koneksi yang memakai password lama akan gagal sampai aplikasi memakai password baru.'}
                  {db.adopted && ' Database ini hasil adopsi, jadi periksa dulu apakah ada aplikasi lama yang menyimpan password-nya sendiri.'}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Batal</AlertDialogCancel>
                <AlertDialogAction onClick={() => rotate.mutate()}>{isS3 ? 'Rotasi access key' : 'Rotasi password'}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </section>

      {db.adopted ? (
        <section className="rounded-xl border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold">Lepas dari DataDock</h2>
              <p className="mt-0.5 text-sm text-muted-foreground">
                {isAdmin
                  ? 'DataDock berhenti mengelola database ini dan CI/CD variable-nya dihapus. Database, user, dan datanya tetap ada di server.'
                  : 'Database hasil adopsi tidak dihapus lewat DataDock. Hubungi admin platform bila ingin melepasnya.'}
              </p>
            </div>
            {isAdmin && <Button variant="outline" onClick={() => setConfirmDetach(true)}>Lepas database</Button>}
          </div>
        </section>
      ) : (
        <section className="rounded-xl border border-destructive/30 bg-card">
          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold text-destructive">Hapus {noun}</h2>
              <p className="mt-0.5 text-sm text-muted-foreground">{isS3
                ? 'Bucket beserta semua objeknya, access key, dan CI/CD variable dihapus. Backup terakhir (tar.gz) dibuat dulu dan disimpan 7 hari.'
                : 'Database, user, dan CI/CD variable dihapus. Backup terakhir dibuat dulu dan disimpan 7 hari.'}</p>
            </div>
            <Button variant="destructive" onClick={() => setConfirmDelete(true)}>Hapus {noun}</Button>
          </div>
        </section>
      )}

      <ConfirmByName
        open={confirmDetach} onOpenChange={setConfirmDetach} name={db.name} title={`Lepas ${db.name}?`} action="Lepas database"
        description={<>DataDock berhenti mengelola <Mono className="text-foreground">{db.connection?.database}</Mono>: tidak ada backup, quota, maupun CI/CD variable lagi. Data tidak dihapus.</>}
        busy={detach.isPending} error={detach.error} onConfirm={() => detach.mutate()}
      />

      <ConfirmByName
        open={confirmDelete} onOpenChange={setConfirmDelete} name={db.name} title={`Hapus ${db.name}?`} action="Hapus permanen"
        description={<>Semua data di <Mono className="text-foreground">{db.connection?.database}</Mono> akan dihapus. Aksi ini tidak bisa dibatalkan dari UI.</>}
        busy={remove.isPending} error={remove.error} onConfirm={() => remove.mutate()}
      />
    </div>
  )
}

export function DatabasePage({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ['database', id], queryFn: () => api<Detail>('GET', `/api/databases/${id}`),
    refetchInterval: d => (d.state.data?.status === 'provisioning' ? 1000 : false),
  })
  if (q.isLoading) return <div className="space-y-4"><Skeleton className="h-12 w-72" /><Skeleton className="h-9 w-96" /><Skeleton className="h-64" /></div>
  if (q.error) return <ErrorAlert error={q.error} />
  const db = q.data!

  return (
    <>
      <PageHeader
        eyebrow={
          <GroupCrumbs group={parentOf(db.project.path)}>
            <span className="mx-1">/</span>
            <Link href={`/projects/${db.project.id}`} className="font-mono hover:text-foreground">{db.project.path.split('/').pop()}</Link><span className="mx-1">/</span>{db.name}
          </GroupCrumbs>
        }
        title={<span className="flex items-center gap-3"><EngineMark engine={db.engine} size="lg" />{db.name}</span>}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{engineLabel(db.engine)}</span>
            <Badge variant="outline" className="font-mono font-normal">{db.environment}</Badge>
            <span className="tabular-nums">{formatBytes(db.sizeBytes)}</span>
            <StatusIndicator status={db.status} />
            {db.adopted && <AdoptedBadge />}
          </span>
        }
      />

      {db.status === 'read_only' && (
        <Alert className="mb-6 border-warning/40 text-warning [&>svg]:text-warning">
          <TriangleAlert /><AlertTitle>Hanya bisa dibaca</AlertTitle>
          <AlertDescription>Penyimpanan project melewati quota. Hapus data yang tidak perlu atau minta admin menaikkan quota.</AlertDescription>
        </Alert>
      )}
      {db.status === 'blocked' && (
        <Alert variant="destructive" className="mb-6">
          <Ban /><AlertTitle>Koneksi diblokir</AlertTitle>
          <AlertDescription>Penyimpanan project jauh melewati quota. Koneksi ditolak sampai pemakaian turun atau quota dinaikkan admin.</AlertDescription>
        </Alert>
      )}

      <Tabs defaultValue="connection">
        <TabsList variant="line" className="mb-6 h-10 w-full justify-start gap-5 border-b p-0">
          <TabsTrigger value="connection" className={TAB}>Koneksi</TabsTrigger>
          {db.engine === 's3' && <TabsTrigger value="files" className={TAB}>File</TabsTrigger>}
          {db.engine !== 's3' && <TabsTrigger value="console" className={TAB}>Console</TabsTrigger>}
          {db.engine !== 's3' && <TabsTrigger value="schema" className={TAB}>{db.engine === 'mongo' ? 'Koleksi' : 'Tabel'}</TabsTrigger>}
          <TabsTrigger value="backups" className={TAB}>Backup</TabsTrigger>
          <TabsTrigger value="settings" className={TAB}>Pengaturan</TabsTrigger>
        </TabsList>
        <TabsContent value="connection"><ConnectionTab db={db} /></TabsContent>
        {db.engine === 's3' && <TabsContent value="files"><FilesTab db={db} /></TabsContent>}
        {db.engine !== 's3' && <TabsContent value="console"><ConsoleTab db={db} /></TabsContent>}
        {db.engine !== 's3' && <TabsContent value="schema"><SchemaTab db={db} /></TabsContent>}
        <TabsContent value="backups"><BackupsTab db={db} /></TabsContent>
        <TabsContent value="settings"><SettingsTab db={db} /></TabsContent>
      </Tabs>
    </>
  )
}
