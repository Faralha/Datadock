import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation } from 'wouter'
import { toast } from 'sonner'
import { Database, ExternalLink, Plus, TriangleAlert } from 'lucide-react'
import { api, formatBytes, formatTime, healthQuery, type DatabaseInfo, type Engine, type ProjectDetail } from '@/api'
import { AdoptedBadge, EmptyState, EngineMark, GitlabMark, ENV_EXAMPLES, ENV_RE, ErrorAlert, FavoriteButton, NAME_EXAMPLES, NAME_RE, Suggestions, PageHeader, StatCard, StatusIndicator, engineLabel, useRecordVisit } from '@/components/common'
import { useMe } from '../App.tsx'
import { AppsPanel } from '@/components/apps-panel'
import { GroupCrumbs, parentOf } from '@/components/groups'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'

const ENGINES: Engine[] = ['postgres', 'mariadb', 'mongo', 's3']
const GRID_COLS: Record<number, string> = { 1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-2 sm:grid-cols-4' }
const ENGINE_HINT: Record<Engine, string> = { postgres: 'Relasional, serbaguna', mariadb: 'Kompatibel MySQL', mongo: 'Dokumen JSON', s3: 'File & objek, API S3' }

function CreateDatabaseDialog({ projectId, open, onOpenChange, blocked }: { projectId: number; open: boolean; onOpenChange: (o: boolean) => void; blocked: string | null }) {
  const qc = useQueryClient()
  const [, navigate] = useLocation()
  const health = useQuery(healthQuery)
  const enabled = health.data?.engines
  const available = enabled ? ENGINES.filter(e => e in enabled) : ENGINES
  const [picked, setPicked] = useState<Engine>('postgres')
  const engine = available.includes(picked) ? picked : available[0]
  const [environment, setEnvironment] = useState('dev')
  const [name, setName] = useState('app')
  const create = useMutation({
    mutationFn: () => api<DatabaseInfo>('POST', `/api/projects/${projectId}/databases`, { engine, environment, name }),
    onSuccess: db => {
      qc.invalidateQueries({ queryKey: ['project', projectId] })
      toast.success(`Database ${db.name} siap dipakai`)
      onOpenChange(false)
      navigate(`/databases/${db.id}`)
    },
  })
  const isS3 = engine === 's3'
  // Nama bucket tidak boleh diakhiri tanda hubung (garis bawah jadi tanda hubung)
  const envOk = ENV_RE.test(environment), nameOk = NAME_RE.test(name) && !(isS3 && name.endsWith('_'))
  const prefix = name.toUpperCase() || 'NAMA'

  return (
    <Dialog open={open} onOpenChange={o => { onOpenChange(o); if (!o) create.reset() }}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={e => { e.preventDefault(); create.mutate() }} className="space-y-6">
          <DialogHeader>
            <DialogTitle>{isS3 ? 'Object storage baru' : 'Database baru'}</DialogTitle>
            <DialogDescription>{isS3
              ? 'Bucket dan access key dibuat otomatis, dengan batas ukuran sesuai quota project. Siap dalam beberapa detik.'
              : 'User dan password dibuat otomatis. Database siap dalam beberapa detik.'}</DialogDescription>
          </DialogHeader>

          {blocked && <Alert><TriangleAlert /><AlertDescription>{blocked}</AlertDescription></Alert>}

          <div className="space-y-2">
            <Label>Engine</Label>
            <div role="radiogroup" className={cn('grid gap-2', GRID_COLS[available.length])}>
              {available.map(e => (
                <button key={e} type="button" role="radio" aria-checked={engine === e} onClick={() => setPicked(e)}
                  className={cn('flex flex-col items-start gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                    engine === e ? 'border-foreground/60 bg-accent ring-1 ring-foreground/20' : 'hover:bg-accent/50')}>
                  <EngineMark engine={e} size="sm" />
                  <span>
                    <span className="block text-sm font-medium">{engineLabel(e)}</span>
                    <span className="block text-xs text-muted-foreground">{ENGINE_HINT[e]}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="env">Environment</Label>
              <Input id="env" value={environment} placeholder="dev" onChange={e => setEnvironment(e.target.value.toLowerCase())} aria-invalid={!envOk} />
              <Suggestions values={ENV_EXAMPLES} current={environment} onPick={setEnvironment} />
              <p className="text-xs text-muted-foreground">Samakan dengan environment GitLab, mis. <span className="font-mono">dev</span>, <span className="font-mono">staging</span>, atau <span className="font-mono">prod</span>.</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="name">Nama</Label>
              <Input id="name" value={name} placeholder="app" onChange={e => setName(e.target.value.toLowerCase())} aria-invalid={!nameOk} />
              <Suggestions values={NAME_EXAMPLES} current={name} onPick={setName} />
              <p className="text-xs text-muted-foreground">{isS3
                ? <>Kegunaan bucket, mis. <span className="font-mono">files</span> atau <span className="font-mono">uploads</span>. Huruf kecil, angka, atau _ (jadi - di nama bucket).</>
                : <>Kegunaan database, mis. <span className="font-mono">app</span>, <span className="font-mono">auth</span>, atau <span className="font-mono">analytics</span>. Huruf kecil, angka, atau _.</>}</p>
            </div>
          </div>

          <div className="rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
            Credential dipasang di GitLab sebagai
            <span className="font-mono text-foreground"> {isS3 ? `${prefix}_S3_ENDPOINT` : `${prefix}_DATABASE_URL`}</span>,
            <span className="font-mono text-foreground"> {isS3 ? `${prefix}_S3_SECRET_KEY` : `${prefix}_DB_PASSWORD`}</span>, dan lainnya dengan scope
            <span className="font-mono text-foreground"> {environment || '…'}</span>.
          </div>

          {(!envOk || !nameOk) && <p className="text-xs text-destructive">Environment maks 12 karakter dan nama maks 24 karakter, diawali huruf kecil.</p>}
          <ErrorAlert error={create.error} />

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Batal</Button>
            <Button type="submit" disabled={!envOk || !nameOk || !!blocked || create.isPending}>
              {create.isPending ? 'Membuat…' : isS3 ? 'Buat bucket' : 'Buat database'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function ProjectPage({ projectId }: { projectId: number }) {
  const [creating, setCreating] = useState(false)
  const [, navigate] = useLocation()
  const q = useQuery({ queryKey: ['project', projectId], queryFn: () => api<ProjectDetail>('GET', `/api/projects/${projectId}`) })
  const me = useMe().data
  const favorite = me?.projects.find(p => p.id === projectId)?.favorite ?? false
  useRecordVisit(projectId, q.isSuccess)

  if (q.isLoading) return <div className="space-y-4"><Skeleton className="h-8 w-56" /><div className="grid gap-4 sm:grid-cols-3"><Skeleton className="h-28" /><Skeleton className="h-28" /><Skeleton className="h-28" /></div><Skeleton className="h-48" /></div>
  if (q.error) return <ErrorAlert error={q.error} />
  const { project, role, quota, usage, databases } = q.data!
  const limitBytes = quota.maxSizeMb * 1024 * 1024
  const blocked = usage.databases >= quota.maxDatabases
    ? `Quota penuh: ${usage.databases} dari ${quota.maxDatabases} database sudah dipakai. Hapus database yang tidak dipakai atau minta admin menaikkan quota.`
    : usage.sizeBytes >= limitBytes ? 'Quota penyimpanan penuh. Kosongkan data atau minta admin menaikkan quota.' : null
  const limited = databases.filter(d => d.status === 'read_only' || d.status === 'blocked')

  return (
    <>
      <PageHeader
        eyebrow={<GroupCrumbs group={parentOf(project.path)}><span className="mx-1">/</span><span className="font-mono">{project.path.split('/').pop()}</span></GroupCrumbs>}
        title={<span className="flex items-center gap-3">{project.name}<Badge variant="secondary" className="font-normal">{role === 'maintainer' ? 'Maintainer' : 'Developer'}</Badge><FavoriteButton projectId={projectId} favorite={favorite} /></span>}
        actions={<>
          {me && (
            <>
              {/* Pengaturan CI/CD GitLab hanya terbuka untuk Maintainer project */}
              {role === 'maintainer' && (
                <Button variant="ghost" asChild>
                  <a href={`${me.gitlabUrl}/${project.path}/-/settings/ci_cd#js-cicd-variables-settings`} target="_blank" rel="noreferrer">
                    CI/CD variable<ExternalLink />
                  </a>
                </Button>
              )}
              <Button variant="outline" asChild>
                <a href={`${me.gitlabUrl}/${project.path}`} target="_blank" rel="noreferrer"><GitlabMark />Buka di GitLab</a>
              </Button>
            </>
          )}
          {databases.length > 0 && <Button onClick={() => setCreating(true)}><Plus />Database baru</Button>}
        </>}
      />

      {limited.length > 0 && (
        <Alert className="mb-6 border-warning/40 text-warning [&>svg]:text-warning">
          <TriangleAlert />
          <AlertTitle>Penyimpanan melewati quota</AlertTitle>
          <AlertDescription>{limited.length} database tidak bisa ditulisi. Hapus data yang tidak perlu (terdeteksi dalam ±5 menit) atau minta admin menaikkan quota.</AlertDescription>
        </Alert>
      )}

      <div className="mb-10 grid gap-4 sm:grid-cols-3">
        <StatCard label="Database" value={<>{usage.databases}<span className="text-base font-normal text-muted-foreground"> / {quota.maxDatabases}</span></>}
          progress={(usage.databases / quota.maxDatabases) * 100} />
        <StatCard label="Penyimpanan" value={<>{formatBytes(usage.sizeBytes)}<span className="text-base font-normal text-muted-foreground"> / {formatBytes(limitBytes)}</span></>}
          progress={(usage.sizeBytes / limitBytes) * 100} tone={usage.sizeBytes >= limitBytes ? 'danger' : 'default'} />
        <StatCard label="Batas per database" value={<>{quota.maxConnections}<span className="text-base font-normal text-muted-foreground"> koneksi</span></>}
          hint="Query dihentikan setelah 30 detik" />
      </div>

      <AppsPanel projectId={projectId} projectPath={project.path} />

      {databases.length === 0 ? (
        <EmptyState icon={<Database className="size-5" />} title="Belum ada database"
          description="Buat database pertama untuk project ini. Credential otomatis tersedia di CI/CD GitLab."
          action={<Button onClick={() => setCreating(true)}><Plus />Buat database</Button>} />
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-5">Database</TableHead>
                <TableHead>Environment</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Ukuran</TableHead>
                <TableHead className="hidden pr-5 text-right md:table-cell">Dibuat</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {databases.map(d => (
                <TableRow key={d.id} className="cursor-pointer" onClick={() => navigate(`/databases/${d.id}`)}>
                  <TableCell className="py-3 pl-5">
                    <Link href={`/databases/${d.id}`} className="flex items-center gap-3 outline-none" onClick={e => e.stopPropagation()}>
                      <EngineMark engine={d.engine} />
                      <span className="min-w-0">
                        <span className="flex items-center gap-2 font-medium">{d.name}{d.adopted && <AdoptedBadge />}</span>
                        <span className="block font-mono text-xs text-muted-foreground">{d.connection?.database}</span>
                      </span>
                    </Link>
                  </TableCell>
                  <TableCell><Badge variant="outline" className="font-mono font-normal">{d.environment}</Badge></TableCell>
                  <TableCell><StatusIndicator status={d.status} /></TableCell>
                  <TableCell className="text-right tabular-nums">{formatBytes(d.sizeBytes)}</TableCell>
                  <TableCell className="hidden pr-5 text-right text-muted-foreground md:table-cell">{formatTime(d.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <CreateDatabaseDialog projectId={projectId} open={creating} onOpenChange={setCreating} blocked={blocked} />
    </>
  )
}
