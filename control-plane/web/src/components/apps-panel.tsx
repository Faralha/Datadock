// Aplikasi project di platform deploy MCI: tombol status/log/restart/start/stop per environment. Tiap klik menjalankan
// job ops GitLab atas nama user; panel progres menjelaskan apa yang sedang ditunggu (antrean runner, aksi lain di repo
// yang sama, atau tahap engine) sampai job selesai.
import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Activity, Ban, CircleCheck, CircleX, Clock, EllipsisVertical, ExternalLink, Hourglass, LoaderCircle, Play, Radio, RotateCw, ScrollText, Square, TriangleAlert } from 'lucide-react'
import { api, ApiError, formatTime, type AppAction, type AppActionView, type AppEnvironment } from '@/api'
import { useMe } from '../App.tsx'
import { Dot, ErrorAlert, GitlabMark } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { cn } from '@/lib/utils'

const POLL_MS = 2000
const ACTION_LABEL: Record<AppAction, string> = { status: 'Status', logs: 'Log', restart: 'Restart', start: 'Start', stop: 'Stop' }
// Aksi yang mengubah aplikasi yang sedang dipakai orang lain minta konfirmasi dulu
const CONFIRM: Partial<Record<AppAction, (env: string) => string>> = {
  stop: env => `Aplikasi di ${env} akan mati dan tidak bisa diakses sampai di-start lagi atau di-deploy ulang.`,
  restart: env => `Aplikasi di ${env} tidak bisa diakses beberapa detik selama restart.`,
}
const STEPS = [
  { key: 'queued', label: 'Antre' },
  { key: 'running', label: 'Berjalan' },
  { key: 'done', label: 'Selesai' },
] as const
const DEPLOY_TONE: Record<string, 'ok' | 'warn' | 'error' | 'muted'> = { success: 'ok', failed: 'error', running: 'warn', pending: 'warn', manual: 'muted' }

function PhaseIcon({ phase }: { phase: AppActionView['phase'] }) {
  const cls = 'size-4 shrink-0'
  if (phase === 'queued') return <Clock className={cn(cls, 'text-muted-foreground')} />
  if (phase === 'waiting') return <Hourglass className={cn(cls, 'text-warning')} />
  if (phase === 'running') return <LoaderCircle className={cn(cls, 'animate-spin text-brand')} />
  if (phase === 'success') return <CircleCheck className={cn(cls, 'text-success')} />
  if (phase === 'failed') return <CircleX className={cn(cls, 'text-destructive')} />
  return <Ban className={cn(cls, 'text-muted-foreground')} />
}

// Detik berjalan di sisi browser di antara dua polling, supaya angka antrean/durasi tidak melompat-lompat
function useTicker(active: boolean) {
  const [, setNow] = useState(0)
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setNow(n => n + 1), 1000)
    return () => clearInterval(t)
  }, [active])
}

function ActionProgress({ actionId, onDone }: { actionId: string; onDone: () => void }) {
  const q = useQuery({
    queryKey: ['app-action', actionId],
    queryFn: () => api<AppActionView>('GET', `/api/app-actions/${actionId}`),
    refetchInterval: query => (query.state.data?.done || query.state.error ? false : POLL_MS),
  })
  const v = q.data
  useTicker(!!v && !v.done)
  useEffect(() => { if (v?.done) onDone() }, [v?.done]) // eslint-disable-line react-hooks/exhaustive-deps

  if (q.error) return <ErrorAlert error={q.error} className="mt-4" />
  if (!v) return <Skeleton className="mt-4 h-16" />
  const stepIndex = v.done ? 2 : v.phase === 'queued' ? 0 : 1

  return (
    <div className="mt-4 rounded-lg border bg-muted/30 p-3" aria-live="polite">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span><span className="font-medium text-foreground">{ACTION_LABEL[v.action]}</span> oleh {v.requestedBy ?? '—'} · {formatTime(v.createdAt)}</span>
        <a href={v.jobUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">Job GitLab<ExternalLink className="size-3" /></a>
      </div>

      <ol className="mt-3 flex items-center gap-2 text-xs" aria-label="Tahap">
        {STEPS.map((s, i) => (
          <li key={s.key} className="flex flex-1 items-center gap-2">
            <span className={cn('h-1 flex-1 rounded-full', i < stepIndex || (i === stepIndex && v.done) ? (v.phase === 'failed' && i === 2 ? 'bg-destructive' : 'bg-brand') : i === stepIndex ? 'animate-pulse bg-brand/50' : 'bg-muted')} />
            <span className={cn(i === stepIndex ? 'font-medium text-foreground' : 'text-muted-foreground')}>{s.label}</span>
          </li>
        ))}
      </ol>

      <div className="mt-3 flex items-start gap-2 text-sm">
        <PhaseIcon phase={v.phase} />
        <div className="min-w-0">
          <div className="font-medium">{v.message}</div>
          {v.detail && <div className="mt-0.5 break-words text-xs text-muted-foreground">{v.detail}</div>}
          {!v.done && v.phase !== 'queued' && v.durationSeconds !== null && (
            <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">Berjalan {v.durationSeconds} detik</div>
          )}
        </div>
      </div>

      {v.output && (
        <pre className="mt-3 max-h-80 overflow-auto rounded-md border bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre">{v.output}</pre>
      )}
    </div>
  )
}

function EnvironmentCard({ projectId, env, dozzleUrl }: { projectId: number; env: AppEnvironment; dozzleUrl: string | null }) {
  const qc = useQueryClient()
  const [current, setCurrent] = useState<string | null>(env.activeActionId)
  const [confirm, setConfirm] = useState<AppAction | null>(null)
  useEffect(() => { if (env.activeActionId) setCurrent(env.activeActionId) }, [env.activeActionId])
  const running = useQuery<AppActionView>({ queryKey: ['app-action', current], enabled: false })
  const busy = !!current && !running.data?.done

  const run = useMutation({
    mutationFn: (action: AppAction) => api<AppActionView>('POST', `/api/projects/${projectId}/apps/${env.name}/actions`, { action }),
    onSuccess: v => {
      qc.setQueryData(['app-action', v.id], v)
      setCurrent(v.id)
    },
    onError: e => {
      // Aksi lain masih berjalan (mis. diklik anggota lain): ikuti aksi itu
      if (e instanceof ApiError && e.status === 409 && typeof e.data.actionId === 'string') {
        setCurrent(e.data.actionId)
        toast.info(e.message)
      }
    },
  })
  const start = (a: AppAction) => (CONFIRM[a] ? setConfirm(a) : run.mutate(a))
  const disabled = (a: AppAction) => !env.actions[a] || busy || run.isPending

  return (
    <div className="rounded-xl border bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Badge variant={env.name === 'prod' ? 'default' : 'secondary'} className="font-mono">{env.name}</Badge>
            <span className="text-xs text-muted-foreground">branch <span className="font-mono">{env.ref}</span></span>
          </div>
          {env.deploy && (
            <a href={env.deploy.webUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
              <Dot tone={DEPLOY_TONE[env.deploy.status] ?? 'muted'} />
              Deploy terakhir {env.pipeline?.sha.slice(0, 8)} · {env.deploy.status}{env.deploy.finishedAt && ` · ${formatTime(env.deploy.finishedAt)}`}
            </a>
          )}
        </div>
        {env.onboarded && (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={disabled('status')} onClick={() => start('status')}><Activity />Status</Button>
            <Button size="sm" variant="outline" disabled={disabled('logs')} onClick={() => start('logs')}><ScrollText />Log</Button>
            {dozzleUrl && (
              <Button size="sm" variant="ghost" asChild><a href={dozzleUrl} target="_blank" rel="noreferrer"><Radio />Log live</a></Button>
            )}
            <Button size="sm" disabled={disabled('restart')} onClick={() => start('restart')}>
              {busy && running.data?.action !== 'status' && running.data?.action !== 'logs' ? <LoaderCircle className="animate-spin" /> : <RotateCw />}Restart
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label="Aksi lain" disabled={busy || run.isPending}><EllipsisVertical /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!env.actions.start} onSelect={() => start('start')}><Play />Start</DropdownMenuItem>
                <DropdownMenuItem disabled={!env.actions.stop} variant="destructive" onSelect={() => start('stop')}><Square />Stop</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>

      {!env.onboarded && (
        <p className="mt-3 text-sm text-muted-foreground">
          Pipeline branch <span className="font-mono">{env.ref}</span> belum memakai pipeline MCI
          (<span className="font-mono">devops/ci-templates/app</span>), jadi aplikasi ini belum bisa dikontrol dari DataDock.
        </p>
      )}
      {env.onboarded && !env.actions.start && (
        <p className="mt-3 text-xs text-muted-foreground">Start dan Stop butuh component versi terbaru; jalankan pipeline <span className="font-mono">{env.ref}</span> sekali lagi setelah memperbaruinya.</p>
      )}

      {run.error && !(run.error instanceof ApiError && run.error.status === 409 && run.error.data.actionId) && <ErrorAlert error={run.error} className="mt-4" />}
      {current && <ActionProgress key={current} actionId={current} onDone={() => qc.invalidateQueries({ queryKey: ['apps', projectId] })} />}

      <AlertDialog open={!!confirm} onOpenChange={o => { if (!o) setConfirm(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm && ACTION_LABEL[confirm]} aplikasi di {env.name}?</AlertDialogTitle>
            <AlertDialogDescription>{confirm && CONFIRM[confirm]?.(env.name)}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Batal</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (confirm) run.mutate(confirm); setConfirm(null) }}>{confirm && ACTION_LABEL[confirm]}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export function AppsPanel({ projectId, projectPath }: { projectId: number; projectPath: string }) {
  const me = useMe().data
  const q = useQuery({
    queryKey: ['apps', projectId],
    queryFn: () => api<{ environments: AppEnvironment[] }>('GET', `/api/projects/${projectId}/apps`),
    enabled: !!me?.appControl,
    retry: false,
  })
  if (!me?.appControl) return null

  const header = (
    <div className="mb-3 flex items-end justify-between gap-2">
      <div>
        <h2 className="text-base font-semibold">Aplikasi</h2>
        <p className="text-xs text-muted-foreground">Dijalankan sebagai job GitLab atas namamu; izin prod mengikuti izin merge ke <span className="font-mono">main</span>.</p>
      </div>
      {me && (
        <Button variant="ghost" size="sm" asChild>
          <a href={`${me.gitlabUrl}/${projectPath}/-/pipelines`} target="_blank" rel="noreferrer"><GitlabMark />Pipeline</a>
        </Button>
      )}
    </div>
  )

  if (q.isLoading) return <section className="mb-10">{header}<div className="grid gap-4 lg:grid-cols-2"><Skeleton className="h-28" /><Skeleton className="h-28" /></div></section>
  if (q.error) {
    const relogin = q.error instanceof ApiError && q.error.data.relogin === true
    return (
      <section className="mb-10">
        {header}
        {relogin ? (
          <Alert>
            <TriangleAlert />
            <AlertTitle>Login ulang untuk mengontrol aplikasi</AlertTitle>
            <AlertDescription>
              <p>DataDock butuh izin baru dari GitLab untuk menjalankan job atas namamu.</p>
              <Button size="sm" className="mt-2" asChild><a href="/auth/login">Login ulang</a></Button>
            </AlertDescription>
          </Alert>
        ) : <ErrorAlert error={q.error} />}
      </section>
    )
  }
  const envs = q.data!.environments
  // Project yang sama sekali belum memakai pipeline MCI cukup diberi satu baris, bukan dua kartu kosong
  if (!envs.some(e => e.onboarded)) {
    return (
      <section className="mb-10">
        {header}
        <p className="rounded-xl border border-dashed px-5 py-4 text-sm text-muted-foreground">
          Project ini belum memakai pipeline MCI (<span className="font-mono">devops/ci-templates/app</span>), jadi tombol aplikasi belum tersedia.
          Minta DevOps memindahkannya ke platform deploy baru.
        </p>
      </section>
    )
  }
  return (
    <section className="mb-10">
      {header}
      <div className="grid gap-4 lg:grid-cols-2">
        {envs.map(e => <EnvironmentCard key={e.name} projectId={projectId} env={e} dozzleUrl={me.dozzleUrl} />)}
      </div>
    </section>
  )
}
