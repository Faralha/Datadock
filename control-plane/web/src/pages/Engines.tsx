import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation } from 'wouter'
import { Database } from 'lucide-react'
import { useMe } from '../App.tsx'
import { api, formatBytes, formatTime, type DatabaseItem, type Engine } from '@/api'
import { AdoptedBadge, EmptyState, EngineMark, ErrorAlert, PageHeader, StatusIndicator, engineLabel } from '@/components/common'
import { GroupCrumbs } from '@/components/groups'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'

const ENGINES: Engine[] = ['postgres', 'mariadb', 'mongo', 's3']

type EngineGroup = { engine: Engine; items: DatabaseItem[]; sizeBytes: number; projects: number; environments: [string, number][] }

function aggregate(items: DatabaseItem[]): EngineGroup[] {
  return ENGINES.map(engine => {
    const own = items.filter(d => d.engine === engine)
    const envs = new Map<string, number>()
    for (const d of own) envs.set(d.environment, (envs.get(d.environment) ?? 0) + 1)
    return {
      engine, items: own,
      sizeBytes: own.reduce((s, d) => s + (d.sizeBytes ?? 0), 0),
      projects: new Set(own.map(d => d.projectId)).size,
      environments: [...envs].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    }
  })
}

function EngineTile({ group, active }: { group: EngineGroup; active: boolean }) {
  return (
    <Link href={active ? '/engines' : `/engines/${group.engine}`} aria-current={active ? 'page' : undefined}
      className={cn('flex flex-col gap-4 rounded-xl border bg-card p-4 transition-all hover:border-foreground/20 hover:shadow-sm focus-visible:outline-2 focus-visible:outline-ring',
        active && 'border-foreground/40 ring-1 ring-foreground/15')}>
      <span className="flex items-center gap-2.5">
        <EngineMark engine={group.engine} />
        <span className="text-sm font-medium">{engineLabel(group.engine)}</span>
      </span>
      <span>
        <span className="block text-2xl font-semibold tracking-tight tabular-nums">{group.items.length}</span>
        <span className="block text-xs text-muted-foreground">{formatBytes(group.sizeBytes)} · {group.projects} project</span>
      </span>
    </Link>
  )
}

function EngineSection({ group, projectName }: { group: EngineGroup; projectName: Map<number, string> }) {
  const [, navigate] = useLocation()
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <EngineMark engine={group.engine} size="sm" />
        <h3 className="text-sm font-medium">{engineLabel(group.engine)}</h3>
        <span className="text-xs text-muted-foreground">{group.items.length} database · {formatBytes(group.sizeBytes)}</span>
        <span className="ml-auto flex flex-wrap gap-1">
          {group.environments.map(([env, n]) => (
            <Badge key={env} variant="outline" className="font-mono font-normal">{env} <span className="text-muted-foreground">{n}</span></Badge>
          ))}
        </span>
      </div>
      {group.items.length === 0 ? (
        <div className="rounded-xl border border-dashed px-5 py-6 text-center text-sm text-muted-foreground">Belum ada database {engineLabel(group.engine)}.</div>
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-5">Database</TableHead>
                <TableHead>Project</TableHead>
                <TableHead>Environment</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Ukuran</TableHead>
                <TableHead className="hidden pr-5 text-right md:table-cell">Dibuat</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {[...group.items].sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0)).map(d => (
                <TableRow key={d.id} className="cursor-pointer" onClick={() => navigate(`/databases/${d.id}`)}>
                  <TableCell className="py-3 pl-5">
                    <Link href={`/databases/${d.id}`} className="flex items-center gap-2 font-medium outline-none" onClick={e => e.stopPropagation()}>
                      {d.name}{d.adopted && <AdoptedBadge />}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Link href={`/projects/${d.projectId}`} className="font-mono text-xs text-muted-foreground hover:text-foreground" onClick={e => e.stopPropagation()}>
                      {projectName.get(d.projectId) ?? d.projectId}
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
    </section>
  )
}

// Semua database di project user, dikumpulkan per engine. engine terisi: hanya engine itu.
export function EnginesPage({ engine }: { engine?: string }) {
  const { projects } = useMe().data!
  const q = useQuery({ queryKey: ['databases'], queryFn: () => api<{ databases: DatabaseItem[] }>('GET', '/api/databases') })
  const groups = useMemo(() => aggregate(q.data?.databases ?? []), [q.data])
  const projectName = useMemo(() => new Map(projects.map(p => [p.id, p.path])), [projects])
  const selected = ENGINES.find(e => e === engine)
  // Tanpa filter, engine yang belum dipakai tidak perlu bagian sendiri; kartunya tetap tampil
  const sections = selected ? groups.filter(g => g.engine === selected) : groups.filter(g => g.items.length > 0)

  return (
    <>
      <PageHeader eyebrow={<GroupCrumbs group="—"><span className="mx-1">/</span>Jenis database</GroupCrumbs>}
        title="Jenis database" description="Semua database di project-mu, dikelompokkan menurut engine." />
      {q.error ? <ErrorAlert error={q.error} /> : !q.data ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{ENGINES.map(e => <Skeleton key={e} className="h-32" />)}</div>
      ) : (
        <>
          <div className="mb-10 grid grid-cols-2 gap-3 lg:grid-cols-4">
            {groups.map(g => <EngineTile key={g.engine} group={g} active={g.engine === selected} />)}
          </div>
          {sections.length === 0 ? (
            <EmptyState icon={<Database className="size-5" />} title="Belum ada database"
              description="Database yang dibuat di project-mu akan muncul di sini, dikelompokkan menurut engine." />
          ) : (
            <div className="space-y-10">
              {sections.map(g => <EngineSection key={g.engine} group={g} projectName={projectName} />)}
            </div>
          )}
        </>
      )}
    </>
  )
}
