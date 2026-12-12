// Tab File untuk bucket s3: jelajah per folder, unggah (URL presigned langsung ke Garage), unduh, hapus.
// Server memakai access key bucket itu sendiri; unggah dan hapus tercatat di audit.
import { useRef, useState, type DragEvent } from 'react'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ChevronRight, Download, File as FileIcon, Folder, FolderPlus, HardDrive, RefreshCw, Trash2, Upload, X } from 'lucide-react'
import {
  api, ApiError, formatBytes, formatTime, publicObjectUrl, UPLOAD_MAX_BYTES, type DatabaseInfo, type ObjectPage,
} from '@/api'
import { CopyButton, EmptyState, ErrorAlert, Mono } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'

type Upload = { id: number; name: string; size: number; loaded: number; status: 'running' | 'done' | 'error'; error?: string }

// PUT ke URL presigned dengan progres (fetch belum punya progres unggah)
function putWithProgress(url: string, file: File, onProgress: (loaded: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    if (file.type) xhr.setRequestHeader('content-type', file.type)
    xhr.upload.onprogress = e => onProgress(e.loaded)
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve()
      const msg = /<Message>([^<]*)<\/Message>/.exec(xhr.responseText)?.[1] ?? `HTTP ${xhr.status}`
      reject(new Error(/quota/i.test(msg) ? 'quota bucket penuh' : msg))
    }
    xhr.onerror = () => reject(new Error('koneksi ke penyimpanan gagal (jaringan atau CORS)'))
    xhr.send(file)
  })
}

export function FilesTab({ db }: { db: DatabaseInfo }) {
  const qc = useQueryClient()
  const [prefix, setPrefix] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [uploads, setUploads] = useState<Upload[]>([])
  const [folderOpen, setFolderOpen] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [confirmKeys, setConfirmKeys] = useState<string[] | null>(null)
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const nextId = useRef(0)
  const writable = db.status === 'ready'
  const base = db.s3?.publicBaseUrl ?? null

  const q = useInfiniteQuery({
    queryKey: ['objects', db.id, prefix],
    queryFn: ({ pageParam }) => api<ObjectPage>('GET',
      `/api/databases/${db.id}/objects?prefix=${encodeURIComponent(prefix)}${pageParam ? `&token=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: '',
    getNextPageParam: last => last.nextToken ?? undefined,
  })
  const folders = q.data?.pages.flatMap(p => p.folders) ?? []
  // Objek penanda folder (key = prefix itu sendiri) tidak ditampilkan
  const files = (q.data?.pages.flatMap(p => p.objects) ?? []).filter(o => o.key !== prefix)
  const emptyFolder = !!prefix && q.isSuccess && !folders.length && !files.length
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['objects', db.id] })
    qc.invalidateQueries({ queryKey: ['database', db.id] })
  }
  const open = (p: string) => { setPrefix(p); setSelected(new Set()) }

  const remove = useMutation({
    mutationFn: (keys: string[]) => api<{ deleted: number; failed: { key: string; error: string }[] }>('POST', `/api/databases/${db.id}/objects/delete`, { keys }),
    onSuccess: (r, keys) => {
      setConfirmKeys(null)
      setSelected(new Set())
      if (r.failed.length) toast.error(`${r.failed.length} file gagal dihapus`, { description: r.failed[0].error })
      else toast.success(keys.length === 1 && keys[0] === prefix ? 'Folder dihapus' : `${r.deleted} file dihapus`)
      if (keys.length === 1 && keys[0] === prefix) open(prefix.replace(/[^/]+\/$/, ''))
      refresh()
    },
  })
  const mkdir = useMutation({
    mutationFn: (name: string) => api('POST', `/api/databases/${db.id}/objects/folder`, { key: `${prefix}${name}/` }),
    onSuccess: (_r, name) => { setFolderOpen(false); setFolderName(''); open(`${prefix}${name}/`); refresh() },
  })
  const download = useMutation({
    mutationFn: (key: string) => api<{ url: string }>('GET', `/api/databases/${db.id}/objects/download?key=${encodeURIComponent(key)}`),
    onSuccess: r => { window.location.href = r.url },
    onError: e => toast.error('Unduh gagal', { description: e.message }),
  })

  async function uploadFiles(list: FileList | File[]) {
    const items = [...list]
    if (!items.length) return
    const patch = (id: number, p: Partial<Upload>) => setUploads(u => u.map(x => (x.id === id ? { ...x, ...p } : x)))
    const jobs = items.map(f => ({ file: f, id: nextId.current++ }))
    setUploads(u => [...u.filter(x => x.status === 'running'), ...jobs.map(j => ({ id: j.id, name: j.file.name, size: j.file.size, loaded: 0, status: 'running' as const }))])
    let ok = 0
    // Berurutan: quota dicek server per file, dan satu unggahan gagal tidak menghentikan yang lain
    for (const { file, id } of jobs) {
      try {
        if (file.size > UPLOAD_MAX_BYTES) throw new Error(`lebih dari ${formatBytes(UPLOAD_MAX_BYTES)}; unggah lewat aplikasi atau tool S3`)
        const { url } = await api<{ url: string }>('POST', `/api/databases/${db.id}/objects/upload`, { key: prefix + file.name, size: file.size })
        await putWithProgress(url, file, loaded => patch(id, { loaded }))
        patch(id, { status: 'done', loaded: file.size })
        ok++
      } catch (e) {
        patch(id, { status: 'error', error: e instanceof ApiError || e instanceof Error ? e.message : String(e) })
      }
    }
    if (ok) toast.success(`${ok} file diunggah`)
    refresh()
  }

  function onDrop(e: DragEvent) {
    e.preventDefault()
    setDragging(false)
    if (writable) uploadFiles(e.dataTransfer.files)
  }

  const crumbs = prefix.split('/').filter(Boolean)
  const toggle = (key: string) => setSelected(s => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n })
  const allSelected = files.length > 0 && files.every(f => selected.has(f.key))

  return (
    <section
      className={`rounded-xl border bg-card ${dragging ? 'ring-2 ring-primary/50' : ''}`}
      onDragOver={e => { if (writable) { e.preventDefault(); setDragging(true) } }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3">
        <nav className="flex min-w-0 flex-wrap items-center gap-1 text-sm" aria-label="Folder">
          <button type="button" className="flex items-center gap-1.5 font-mono hover:text-foreground text-muted-foreground" onClick={() => open('')}>
            <HardDrive className="size-4" />{db.connection?.database}
          </button>
          {crumbs.map((c, i) => (
            <span key={i} className="flex items-center gap-1">
              <ChevronRight className="size-3.5 text-muted-foreground" />
              <button type="button" className={`font-mono ${i === crumbs.length - 1 ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                onClick={() => open(crumbs.slice(0, i + 1).join('/') + '/')}>{c}</button>
            </span>
          ))}
        </nav>
        <div className="flex flex-wrap items-center gap-2">
          {selected.size > 0 && (
            <Button variant="destructive" size="sm" disabled={!writable} onClick={() => setConfirmKeys([...selected])}><Trash2 />Hapus {selected.size}</Button>
          )}
          <Button variant="outline" size="sm" onClick={() => q.refetch()} disabled={q.isFetching} aria-label="Muat ulang">
            <RefreshCw className={q.isFetching ? 'animate-spin' : ''} />
          </Button>
          <Button variant="outline" size="sm" disabled={!writable} onClick={() => setFolderOpen(true)}><FolderPlus />Folder baru</Button>
          <Button size="sm" disabled={!writable} onClick={() => fileInput.current?.click()}><Upload />Unggah</Button>
          <input ref={fileInput} type="file" multiple hidden onChange={e => { if (e.target.files) uploadFiles(e.target.files); e.target.value = '' }} />
        </div>
      </div>

      {!writable && (
        <p className="border-b bg-muted/40 px-5 py-2 text-xs text-muted-foreground">
          {db.status === 'read_only' ? 'Bucket hanya bisa dibaca karena quota project terlampaui: unggah dan hapus dinonaktifkan.' : `Bucket berstatus ${db.status}.`}
        </p>
      )}

      {uploads.length > 0 && (
        <div className="space-y-2 border-b px-5 py-3">
          {uploads.map(u => (
            <div key={u.id} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 text-xs">
              <span className="truncate font-mono">{u.name}</span>
              <span className={u.status === 'error' ? 'text-destructive' : 'text-muted-foreground tabular-nums'}>
                {u.status === 'error' ? 'Gagal' : u.status === 'done' ? 'Selesai' : `${Math.round((u.loaded / Math.max(u.size, 1)) * 100)}%`}
              </span>
              {u.status === 'error'
                ? <span className="col-span-2 text-destructive">{u.error}</span>
                : <Progress className="col-span-2 h-1" value={(u.loaded / Math.max(u.size, 1)) * 100} />}
            </div>
          ))}
          {uploads.every(u => u.status !== 'running') && (
            <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => setUploads([])}><X />Tutup</Button>
          )}
        </div>
      )}

      {q.isLoading ? <div className="p-5"><Skeleton className="h-40" /></div>
        : q.error ? <div className="p-5"><ErrorAlert error={q.error} /></div>
        : !folders.length && !files.length ? (
          <div className="p-5">
            <EmptyState icon={<Folder className="size-5" />} title={prefix ? 'Folder kosong' : 'Bucket kosong'}
              description={writable ? 'Seret file ke sini atau klik Unggah. Batas per file lewat DataDock 95 MB.' : 'Belum ada file.'}
              action={emptyFolder && writable
                ? <Button variant="outline" size="sm" onClick={() => setConfirmKeys([prefix])}><Trash2 />Hapus folder ini</Button>
                : undefined} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-10 pl-5">
                  <input type="checkbox" aria-label="Pilih semua file" className="size-4 accent-primary" disabled={!files.length}
                    checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(files.map(f => f.key)))} />
                </TableHead>
                <TableHead>Nama</TableHead>
                <TableHead className="text-right">Ukuran</TableHead>
                <TableHead className="hidden sm:table-cell">Diubah</TableHead>
                <TableHead className="pr-5 text-right"><span className="sr-only">Aksi</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {folders.map(f => (
                <TableRow key={f} className="cursor-pointer" onClick={() => open(f)}>
                  <TableCell className="pl-5" />
                  <TableCell>
                    <span className="flex items-center gap-2"><Folder className="size-4 text-muted-foreground" /><Mono>{f.slice(prefix.length)}</Mono></span>
                  </TableCell>
                  <TableCell className="text-right text-muted-foreground">—</TableCell>
                  <TableCell className="hidden sm:table-cell" />
                  <TableCell className="pr-5 text-right"><ChevronRight className="ml-auto size-4 text-muted-foreground" /></TableCell>
                </TableRow>
              ))}
              {files.map(o => (
                <TableRow key={o.key} data-state={selected.has(o.key) ? 'selected' : undefined}>
                  <TableCell className="pl-5">
                    <input type="checkbox" aria-label={`Pilih ${o.key}`} className="size-4 accent-primary" checked={selected.has(o.key)} onChange={() => toggle(o.key)} />
                  </TableCell>
                  <TableCell className="max-w-0 w-full">
                    <span className="flex min-w-0 items-center gap-2"><FileIcon className="size-4 shrink-0 text-muted-foreground" /><Mono className="truncate">{o.key.slice(prefix.length)}</Mono></span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums whitespace-nowrap">{formatBytes(o.size)}</TableCell>
                  <TableCell className="hidden whitespace-nowrap text-muted-foreground sm:table-cell">{formatTime(o.lastModified)}</TableCell>
                  <TableCell className="pr-5">
                    <div className="flex items-center justify-end gap-0.5">
                      {base && <CopyButton value={publicObjectUrl(base, o.key)} label="Salin URL publik" />}
                      <Button variant="ghost" size="icon-sm" className="size-7 text-muted-foreground" aria-label={`Unduh ${o.key}`}
                        disabled={download.isPending} onClick={() => download.mutate(o.key)}><Download className="size-3.5" /></Button>
                      <Button variant="ghost" size="icon-sm" className="size-7 text-muted-foreground hover:text-destructive" aria-label={`Hapus ${o.key}`}
                        disabled={!writable} onClick={() => setConfirmKeys([o.key])}><Trash2 className="size-3.5" /></Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

      {q.hasNextPage && (
        <div className="border-t px-5 py-3 text-center">
          <Button variant="outline" size="sm" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
            {q.isFetchingNextPage ? 'Memuat…' : 'Muat lebih banyak'}
          </Button>
        </div>
      )}

      <Dialog open={folderOpen} onOpenChange={o => { setFolderOpen(o); if (!o) mkdir.reset() }}>
        <DialogContent>
          <form onSubmit={e => { e.preventDefault(); if (folderName) mkdir.mutate(folderName) }}>
            <DialogHeader>
              <DialogTitle>Folder baru</DialogTitle>
              <DialogDescription>Dibuat di <Mono className="text-foreground">/{prefix}</Mono>. Folder di S3 hanyalah awalan nama file.</DialogDescription>
            </DialogHeader>
            <div className="my-4 space-y-2">
              <Label htmlFor="folder-name">Nama</Label>
              <Input id="folder-name" autoFocus value={folderName} onChange={e => setFolderName(e.target.value.replace(/\//g, ''))} placeholder="mis. gambar" />
              <ErrorAlert error={mkdir.error} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setFolderOpen(false)}>Batal</Button>
              <Button type="submit" disabled={!folderName || mkdir.isPending}>Buat folder</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmKeys} onOpenChange={o => { if (!o) { setConfirmKeys(null); remove.reset() } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmKeys?.length === 1 ? `Hapus ${confirmKeys[0] === prefix ? 'folder' : ''} ${confirmKeys[0].slice(confirmKeys[0] === prefix ? 0 : prefix.length)}?` : `Hapus ${confirmKeys?.length} file?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              File dihapus permanen dari bucket. Backup harian yang sudah dibuat tetap memuatnya sampai kedaluwarsa (7 hari).{base && ' Salinan di cache Cloudflare bisa tetap terlihat sampai kedaluwarsa.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ErrorAlert error={remove.error} />
          <AlertDialogFooter>
            <AlertDialogCancel>Batal</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" disabled={remove.isPending}
              onClick={e => { e.preventDefault(); if (confirmKeys) remove.mutate(confirmKeys) }}>
              {remove.isPending ? 'Menghapus…' : 'Hapus'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
