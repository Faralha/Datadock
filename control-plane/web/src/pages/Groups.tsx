import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'wouter'
import { FolderTree, Search, X } from 'lucide-react'
import { useMe } from '../App.tsx'
import { api, formatBytes, type ProjectSummary } from '@/api'
import { EmptyState, EngineMark, GitlabMark, PageHeader, StatCard } from '@/components/common'
import { GroupCard, GroupCrumbs, groupHref, groupStats, inGroup, parentOf } from '@/components/groups'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ProjectGrid, byUsage } from './Projects.tsx'

function useSummaries() {
  const summaries = useQuery({ queryKey: ['projects'], queryFn: () => api<{ projects: ProjectSummary[] }>('GET', '/api/projects') })
  const byId = useMemo(() => new Map(summaries.data?.projects.map(s => [s.id, s])), [summaries.data])
  return { loaded: !!summaries.data, byId }
}

// Semua grup parent GitLab dari project yang bisa diakses user
export function GroupsPage() {
  const { projects } = useMe().data!
  const { loaded, byId } = useSummaries()
  const [query, setQuery] = useState('')
  const groups = useMemo(() => groupStats(projects, byId), [projects, byId])
  const q = query.trim().toLowerCase()
  const shown = groups.filter(g => !q || g.path.toLowerCase().includes(q))

  return (
    <>
      <PageHeader eyebrow={<GroupCrumbs group="—"><span className="mx-1">/</span>Grup</GroupCrumbs>}
        title="Grup" description="Project dikelompokkan menurut grup parent-nya di GitLab." />
      <div className="mb-6 flex justify-end">
        <div className="relative sm:w-80">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={e => setQuery(e.target.value)} placeholder="Cari grup…" aria-label="Cari grup" className="pr-8 pl-8" />
          {query && (
            <button type="button" onClick={() => setQuery('')} aria-label="Hapus pencarian"
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground">
              <X className="size-4" />
            </button>
          )}
        </div>
      </div>
      {shown.length === 0 ? (
        <EmptyState icon={<FolderTree className="size-5" />} title={groups.length ? 'Tidak ada grup yang cocok' : 'Belum ada grup'}
          description={groups.length ? `Tidak ada grup dengan path yang memuat "${query.trim()}".` : 'Kamu belum punya akses ke project GitLab mana pun.'} />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {shown.map(g => <GroupCard key={g.path} group={g} loading={!loaded} />)}
        </div>
      )}
    </>
  )
}

// Satu grup beserta subgrupnya: project dikumpulkan per parent langsung
export function GroupPage({ path }: { path: string }) {
  const { projects, gitlabUrl } = useMe().data!
  const { loaded, byId } = useSummaries()
  const members = useMemo(() => projects.filter(p => inGroup(p.path, path)), [projects, path])
  const sections = useMemo(() => {
    const map = new Map<string, typeof members>()
    for (const p of [...members].sort(byUsage(byId))) map.set(parentOf(p.path), [...(map.get(parentOf(p.path)) ?? []), p])
    // Project langsung di grup ini dulu, lalu subgrup menurut path
    return [...map].sort(([a], [b]) => (a === path ? -1 : b === path ? 1 : a.localeCompare(b)))
  }, [members, byId, path])

  const databases = members.reduce((s, p) => s + (byId.get(p.id)?.databases ?? 0), 0)
  const size = members.reduce((s, p) => s + (byId.get(p.id)?.sizeBytes ?? 0), 0)
  const engines = [...new Set(members.flatMap(p => byId.get(p.id)?.engines ?? []))]
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '—'

  return (
    <>
      <PageHeader eyebrow={<GroupCrumbs group={parent}><span className="mx-1">/</span><span className="font-mono">{path.split('/').pop()}</span></GroupCrumbs>}
        title={<span className="flex items-center gap-3"><FolderTree className="size-6 text-muted-foreground" />{path.split('/').pop()}</span>}
        description={<span className="font-mono">{path}</span>}
        actions={
          <Button variant="ghost" asChild>
            <a href={`${gitlabUrl}/${path}`} target="_blank" rel="noreferrer"><GitlabMark className="size-4" />Buka di GitLab</a>
          </Button>
        } />

      {members.length === 0 ? (
        <EmptyState icon={<FolderTree className="size-5" />} title="Grup tidak ditemukan"
          description="Tidak ada project di grup ini yang bisa kamu akses."
          action={<Button asChild variant="outline"><Link href="/groups">Lihat semua grup</Link></Button>} />
      ) : (
        <>
          <div className="mb-10 grid gap-4 sm:grid-cols-3">
            <StatCard label="Project" value={members.length} hint={sections.length > 1 ? `Termasuk ${sections.filter(([g]) => g !== path).length} subgrup` : 'Yang bisa kamu akses'} />
            <StatCard label="Database" value={loaded ? databases : '…'}
              hint={engines.length ? <span className="flex gap-1">{engines.map(e => <EngineMark key={e} engine={e} size="sm" />)}</span> : 'Belum ada database'} />
            <StatCard label="Total penyimpanan" value={loaded ? formatBytes(size) : '…'} hint="Diperbarui tiap 5 menit" />
          </div>
          <div className="space-y-8">
            {sections.map(([group, items]) => (
              <section key={group}>
                <div className="mb-3 flex items-center gap-2">
                  <FolderTree className="size-4 text-muted-foreground" />
                  <h3 className="font-mono text-sm">
                    {group === path ? group : <Link href={groupHref(group)} className="hover:underline hover:underline-offset-2">{group}</Link>}
                  </h3>
                  <span className="text-xs text-muted-foreground">{items.length} project</span>
                </div>
                <ProjectGrid projects={items} byId={byId} />
              </section>
            ))}
          </div>
        </>
      )}
    </>
  )
}
