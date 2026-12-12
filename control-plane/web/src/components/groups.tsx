import { Fragment, type ReactNode } from 'react'
import { Link } from 'wouter'
import { ArrowUpRight, FolderTree } from 'lucide-react'
import { formatBytes, type Engine, type Me, type ProjectSummary } from '@/api'
import { EngineMark } from '@/components/common'
import { Skeleton } from '@/components/ui/skeleton'

type Project = Me['projects'][number]

// Grup parent GitLab: path tanpa segmen terakhir (lab/tim-a → lab, lab/riset/x → lab/riset)
export const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '—'

// Project termasuk grup bila grup itu parent-nya atau leluhurnya (lab memuat lab/riset/x)
export const inGroup = (path: string, group: string) => parentOf(path) === group || path.startsWith(`${group}/`)

export const groupHref = (group: string) => `/groups/${group}`

export type GroupStats = { path: string; projects: number; databases: number; sizeBytes: number; engines: Engine[] }

// lab/riset → [lab, lab/riset]; project tanpa grup tetap di '—'
const ancestors = (group: string) => group === '—' ? [group] : group.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'))

// Satu entri per grup dan tiap leluhurnya, angka termasuk subgrup (sama dengan halaman grup);
// diurutkan menurut jumlah database lalu path
export function groupStats(projects: Project[], byId: Map<number, ProjectSummary>): GroupStats[] {
  const groups = new Map<string, GroupStats>()
  for (const p of projects) {
    const s = byId.get(p.id)
    for (const key of ancestors(parentOf(p.path))) {
      const g = groups.get(key) ?? { path: key, projects: 0, databases: 0, sizeBytes: 0, engines: [] }
      g.projects++
      g.databases += s?.databases ?? 0
      g.sizeBytes += s?.sizeBytes ?? 0
      g.engines = [...new Set([...g.engines, ...(s?.engines ?? [])])]
      groups.set(key, g)
    }
  }
  return [...groups.values()].sort((a, b) => b.databases - a.databases || b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path))
}

// Overview / lab / riset: tiap segmen grup bisa diklik, segmen terakhir opsional (nama project/database)
export function GroupCrumbs({ group, children }: { group: string; children?: ReactNode }) {
  const segments = group === '—' ? [] : group.split('/')
  return (
    <div className="flex flex-wrap items-center text-xs text-muted-foreground">
      <Link href="/" className="hover:text-foreground">Overview</Link>
      {segments.map((s, i) => (
        <Fragment key={i}>
          <span className="mx-1">/</span>
          <Link href={groupHref(segments.slice(0, i + 1).join('/'))} className="font-mono hover:text-foreground">{s}</Link>
        </Fragment>
      ))}
      {children}
    </div>
  )
}

export function GroupCard({ group, loading }: { group: GroupStats; loading?: boolean }) {
  const linkable = group.path !== '—'
  return (
    <div className="group relative rounded-xl border bg-card p-4 transition-all has-[a:hover]:border-foreground/20 has-[a:hover]:shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"><FolderTree className="size-4" /></span>
          <div className="min-w-0">
            {linkable ? (
              <Link href={groupHref(group.path)} className="block truncate font-medium after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-ring">
                {group.path.split('/').pop()}
              </Link>
            ) : <span className="block truncate font-medium">Tanpa grup</span>}
            <div className="truncate font-mono text-xs text-muted-foreground">{group.path}</div>
          </div>
        </div>
        {linkable && <ArrowUpRight className="pointer-events-none size-4 shrink-0 text-muted-foreground transition-transform group-has-[a:hover]:-translate-y-0.5 group-has-[a:hover]:translate-x-0.5" />}
      </div>
      <div className="mt-4 flex items-center justify-between gap-3">
        {loading ? <Skeleton className="h-6 w-40" /> : (
          <span className="text-xs text-muted-foreground">
            {group.projects} project · {group.databases} database · {formatBytes(group.sizeBytes)}
          </span>
        )}
        {group.engines.length > 0 && (
          <div className="flex gap-1">{group.engines.map(e => <EngineMark key={e} engine={e} size="sm" />)}</div>
        )}
      </div>
    </div>
  )
}
