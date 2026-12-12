import { useEffect, useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Check, Copy, AlertCircle, Star, ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { siGitlab, siMariadb, siMongodb, siPostgresql, siRedis } from 'simple-icons'
import { cn } from '@/lib/utils'
import { api, type DatabaseInfo, type Engine, type Me, type ProjectSummary } from '@/api'

// Logo engine dari Simple Icons (CC0), di kotak berwarna merek. Redis sudah ada logonya meski belum jadi engine.
// Object storage (Garage) tidak punya ikon di Simple Icons: ember sederhana.
// Warna gelap MariaDB (#003545) diganti warna sekundernya di tema gelap supaya tetap terlihat.
export type EngineBrand = Engine | 'redis'
const BUCKET_PATH = 'M12 2C7.03 2 3 3.12 3 4.5v.24l2.1 14.7C5.3 20.9 8.4 22 12 22s6.7-1.1 6.9-2.56L21 4.74V4.5C21 3.12 16.97 2 12 2zm0 2c3.6 0 6.2.72 6.83 1.25C18.2 5.78 15.6 6.5 12 6.5s-6.2-.72-6.83-1.25C5.8 4.72 8.4 4 12 4zm0 4.5c2.62 0 5.07-.37 6.6-1.03l-1.6 11.22c-.45.4-2.2.81-5 .81s-4.55-.41-5-.81L5.4 7.47C6.93 8.13 9.38 8.5 12 8.5z'
const ENGINE_MARK: Record<EngineBrand, { label: string; path: string; className: string }> = {
  postgres: { label: 'PostgreSQL', path: siPostgresql.path, className: 'bg-[#4169E1]/10 text-[#4169E1] ring-[#4169E1]/25 dark:text-[#8aa5f2]' },
  mariadb: { label: 'MariaDB', path: siMariadb.path, className: 'bg-[#003545]/8 text-[#003545] ring-[#003545]/20 dark:bg-[#c0765a]/12 dark:text-[#d9967b] dark:ring-[#c0765a]/30' },
  mongo: { label: 'MongoDB', path: siMongodb.path, className: 'bg-[#47A248]/10 text-[#3d8b3e] ring-[#47A248]/25 dark:text-[#6cc46d]' },
  s3: { label: 'Object storage', path: BUCKET_PATH, className: 'bg-[#F59E0B]/10 text-[#b45309] ring-[#F59E0B]/25 dark:text-[#fbbf24]' },
  redis: { label: 'Redis', path: siRedis.path, className: 'bg-[#FF4438]/10 text-[#e0392e] ring-[#FF4438]/25 dark:text-[#ff6b61]' },
}
export const engineLabel = (e: EngineBrand) => ENGINE_MARK[e].label

export function EngineMark({ engine, size = 'md' }: { engine: EngineBrand; size?: 'sm' | 'md' | 'lg' }) {
  const m = ENGINE_MARK[engine]
  return (
    <span role="img" aria-label={m.label} title={m.label}
      className={cn('inline-flex shrink-0 items-center justify-center rounded-md ring-1 ring-inset', m.className,
        size === 'sm' && 'size-6', size === 'md' && 'size-8', size === 'lg' && 'size-11')}>
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={cn(size === 'sm' && 'size-3.5', size === 'md' && 'size-4.5', size === 'lg' && 'size-6')}>
        <path d={m.path} />
      </svg>
    </span>
  )
}

export function GitlabMark({ className }: { className?: string }) {
  return <svg viewBox="0 0 24 24" fill="#FC6D26" aria-hidden className={className}><path d={siGitlab.path} /></svg>
}

const STATUS: Record<DatabaseInfo['status'], { label: string; dot: string; text: string }> = {
  provisioning: { label: 'Provisioning', dot: 'bg-muted-foreground animate-pulse', text: 'text-muted-foreground' },
  ready: { label: 'Aktif', dot: 'bg-success', text: 'text-foreground' },
  read_only: { label: 'Read-only', dot: 'bg-warning', text: 'text-warning' },
  blocked: { label: 'Diblokir', dot: 'bg-destructive', text: 'text-destructive' },
  deleting: { label: 'Menghapus', dot: 'bg-muted-foreground animate-pulse', text: 'text-muted-foreground' },
}
export function AdoptedBadge() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex items-center rounded-md border border-dashed px-1.5 py-0.5 text-xs font-normal text-muted-foreground">Diadopsi</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">Database ini sudah ada sebelum DataDock dan diambil alih oleh admin. Tidak bisa dihapus dari DataDock.</TooltipContent>
    </Tooltip>
  )
}

export function StatusIndicator({ status }: { status: DatabaseInfo['status'] }) {
  const s = STATUS[status] ?? STATUS.provisioning
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-xs font-medium', s.text)}>
      <span className={cn('size-1.5 rounded-full', s.dot)} />{s.label}
    </span>
  )
}

export function Dot({ tone }: { tone: 'ok' | 'warn' | 'error' | 'muted' }) {
  return <span className={cn('inline-block size-1.5 rounded-full', {
    ok: 'bg-success', warn: 'bg-warning', error: 'bg-destructive', muted: 'bg-muted-foreground',
  }[tone])} />
}

export function CopyButton({ value, label = 'Salin' }: { value: string; label?: string }) {
  const [done, setDone] = useState(false)
  useEffect(() => { if (done) { const t = setTimeout(() => setDone(false), 1400); return () => clearTimeout(t) } }, [done])
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" className="size-7 text-muted-foreground"
          onClick={async () => { await navigator.clipboard.writeText(value); setDone(true) }} aria-label={label}>
          {done ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{done ? 'Tersalin' : label}</TooltipContent>
    </Tooltip>
  )
}

export function ErrorAlert({ error, className }: { error: unknown; className?: string }) {
  if (!error) return null
  return (
    <Alert variant="destructive" className={className}>
      <AlertCircle />
      <AlertDescription>{error instanceof Error ? error.message : String(error)}</AlertDescription>
    </Alert>
  )
}

export function PageHeader({ title, description, actions, eyebrow }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; eyebrow?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0 space-y-1.5">
        {eyebrow}
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <div className="text-sm text-muted-foreground">{description}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

export function StatCard({ label, value, hint, progress, tone }: {
  label: string; value: ReactNode; hint?: ReactNode; progress?: number; tone?: 'default' | 'danger'
}) {
  return (
    <div className="rounded-xl border bg-card p-5">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-2 text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
      {progress !== undefined && (
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-muted">
          <div className={cn('h-full rounded-full transition-all', tone === 'danger' ? 'bg-destructive' : progress >= 100 ? 'bg-warning' : 'bg-brand')}
            style={{ width: `${Math.min(100, Math.max(progress, progress > 0 ? 2 : 0))}%` }} />
        </div>
      )}
      {hint && <div className="mt-2 text-xs text-muted-foreground">{hint}</div>}
    </div>
  )
}

export function EmptyState({ icon, title, description, action }: { icon: ReactNode; title: string; description: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center rounded-xl border border-dashed px-6 py-14 text-center">
      <div className="mb-4 flex size-11 items-center justify-center rounded-xl border bg-card text-muted-foreground shadow-xs">{icon}</div>
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="mt-1 max-w-sm text-sm text-muted-foreground">{description}</p>
      {action && <div className="mt-5">{action}</div>}
    </div>
  )
}

// Konfirmasi dengan ketik ulang nama (hapus database, perintah destruktif di console)
export function ConfirmByName({ open, name, title, description, action, busy, error, onConfirm, onOpenChange }: {
  open: boolean; name: string; title: string; description: ReactNode; action: string; busy?: boolean; error?: unknown
  onConfirm: () => void; onOpenChange: (open: boolean) => void
}) {
  const [typed, setTyped] = useState('')
  useEffect(() => { if (open) setTyped('') }, [open])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={e => { e.preventDefault(); if (typed === name) onConfirm() }} className="space-y-5">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription asChild><div>{description}</div></DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="confirm-name" className="font-normal text-muted-foreground">
              Ketik <span className="font-mono font-medium text-foreground">{name}</span> untuk melanjutkan
            </Label>
            <Input id="confirm-name" autoFocus autoComplete="off" spellCheck={false} value={typed} onChange={e => setTyped(e.target.value)} />
          </div>
          <ErrorAlert error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Batal</Button>
            <Button type="submit" variant="destructive" disabled={typed !== name || busy}>{busy ? 'Memproses…' : action}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn('font-mono text-[13px]', className)}>{children}</span>
}

// Ubah field project di cache ['me'] dan ['projects'] supaya sidebar dan dashboard langsung ikut berubah
function patchProjectCaches(qc: ReturnType<typeof useQueryClient>, projectId: number, patch: Partial<Me['projects'][number]>) {
  qc.setQueryData<Me>(['me'], me => me && { ...me, projects: me.projects.map(p => p.id === projectId ? { ...p, ...patch } : p) })
  qc.setQueryData<{ projects: ProjectSummary[] }>(['projects'], d => d && { projects: d.projects.map(p => p.id === projectId ? { ...p, ...patch } : p) })
}

// Server mencatat kunjungan saat halaman project dibuka; cache sisi klien diselaraskan untuk sidebar "Terbaru"
export function useRecordVisit(projectId: number, loaded: boolean) {
  const qc = useQueryClient()
  useEffect(() => {
    if (loaded) patchProjectCaches(qc, projectId, { lastVisitedAt: new Date().toISOString() })
  }, [qc, projectId, loaded])
}

export function FavoriteButton({ projectId, favorite, className }: { projectId: number; favorite: boolean; className?: string }) {
  const qc = useQueryClient()
  const toggle = useMutation({
    mutationFn: (next: boolean) => api('PUT', `/api/projects/${projectId}/favorite`, { favorite: next }),
    onMutate: next => patchProjectCaches(qc, projectId, { favorite: next }),
    onError: (_e, next) => {
      patchProjectCaches(qc, projectId, { favorite: !next })
      toast.error('Gagal menyimpan favorit')
    },
  })
  const label = favorite ? 'Hapus dari favorit' : 'Tambahkan ke favorit'
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} aria-pressed={favorite}
          onClick={e => { e.preventDefault(); e.stopPropagation(); toggle.mutate(!favorite) }}
          className={cn('rounded-md p-1 transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring',
            favorite ? 'text-amber-500' : 'text-muted-foreground hover:text-foreground', className)}>
          <Star className={cn('size-4', favorite && 'fill-current')} />
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function Pagination({ page, pageSize, total, unit, onPage, className }: {
  page: number; pageSize: number; total: number; unit: string; onPage: (p: number) => void; className?: string
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  return (
    <div className={cn('mt-8 flex items-center justify-between gap-3 text-sm text-muted-foreground', className)}>
      <span>{(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} dari {total} {unit}</span>
      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}><ChevronLeft />Sebelumnya</Button>
        <span className="tabular-nums">{page} / {pages}</span>
        <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>Berikutnya<ChevronRight /></Button>
      </div>
    </div>
  )
}

// Pola nama environment dan database (sama dengan validasi server) dan contoh pilihan cepat di formulir
export const ENV_RE = /^[a-z][a-z0-9]{0,11}$/
export const NAME_RE = /^[a-z][a-z0-9_]{0,23}$/
export const ENV_EXAMPLES = ['dev', 'staging', 'prod']
export const NAME_EXAMPLES = ['app', 'auth', 'analytics']

// Pilihan cepat di bawah input: klik untuk mengisi
export function Suggestions({ values, current, onPick }: { values: string[]; current: string; onPick: (v: string) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {values.map(v => (
        <button key={v} type="button" onClick={() => onPick(v)}
          className={cn('rounded-md border px-2 py-0.5 font-mono text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring',
            current === v ? 'border-foreground/40 bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground')}>
          {v}
        </button>
      ))}
    </div>
  )
}

