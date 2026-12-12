import { useMemo, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'wouter'
import { ArrowUpRight, ChevronRight, Database, FolderGit2, FolderTree, GitCommitHorizontal, KeyRound, Lightbulb, Search, Star, X } from 'lucide-react'
import { useMe } from '../App.tsx'
import { api, formatBytes, type Me, type ProjectSummary } from '@/api'
import { EmptyState, EngineMark, FavoriteButton, PageHeader, Pagination, StatCard } from '@/components/common'
import { GroupCard, groupHref, groupStats, parentOf } from '@/components/groups'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'

const PAGE_SIZE = 12
const GROUP_PREVIEW = 6
const CONTRIBUTED_PREVIEW = 6
const GUIDE_KEY = 'datadock.guide.hidden'

type Project = Me['projects'][number]

function groupByParent(projects: Project[]) {
  const groups = new Map<string, Project[]>()
  for (const p of projects) groups.set(parentOf(p.path), [...(groups.get(parentOf(p.path)) ?? []), p])
  return [...groups]
}

// Project yang paling banyak memakai database tampil lebih dulu: jumlah database, lalu ukuran, lalu path
export function byUsage(byId: Map<number, ProjectSummary>) {
  return (a: Project, b: Project) => {
    const sa = byId.get(a.id), sb = byId.get(b.id)
    return (sb?.databases ?? 0) - (sa?.databases ?? 0) || (sb?.sizeBytes ?? 0) - (sa?.sizeBytes ?? 0) || a.path.localeCompare(b.path)
  }
}

// Grup diurutkan menurut total database anggotanya, project di dalam grup menurut pemakaian. Hasilnya tetap
// berurutan per grup, jadi satu grup tidak terpecah di antara halaman yang berjauhan.
function sortGrouped(projects: Project[], byId: Map<number, ProjectSummary>) {
  const total = new Map<string, number>()
  for (const p of projects) total.set(parentOf(p.path), (total.get(parentOf(p.path)) ?? 0) + (byId.get(p.id)?.databases ?? 0))
  const usage = byUsage(byId)
  return [...projects].sort((a, b) => {
    const ga = parentOf(a.path), gb = parentOf(b.path)
    return ga === gb ? usage(a, b) : (total.get(gb)! - total.get(ga)!) || ga.localeCompare(gb)
  })
}

function readGuideHidden() {
  try { return localStorage.getItem(GUIDE_KEY) === '1' } catch { return false }
}

function saveGuideHidden(hidden: boolean) {
  try {
    if (hidden) localStorage.setItem(GUIDE_KEY, '1')
    else localStorage.removeItem(GUIDE_KEY)
  } catch { /* penyimpanan browser tidak tersedia: panduan tampil lagi saat halaman dibuka ulang */ }
}

const GUIDE_STEPS: { icon: ReactNode; title: string; text: ReactNode }[] = [
  { icon: <FolderGit2 />, title: 'Pilih project', text: 'Buka project GitLab tempatmu minimal Developer dari daftar di bawah.' },
  { icon: <Database />, title: 'Buat database', text: 'Klik Database baru, pilih engine, environment, dan nama. Siap dalam beberapa detik.' },
  {
    icon: <KeyRound />, title: 'Pakai variable di project',
    text: <>Credential otomatis tersinkron ke CI/CD variable GitLab, mis. <span className="font-mono text-foreground">APP_DATABASE_URL</span>. Pakai langsung di pipeline.</>,
  },
]

function GettingStarted({ onHide }: { onHide: () => void }) {
  return (
    <section className="mb-10 rounded-xl border bg-card">
      <div className="flex items-center justify-between gap-3 border-b px-5 py-3">
        <h2 className="flex items-center gap-2 text-sm font-medium"><Lightbulb className="size-4 text-amber-500" />Mulai dalam tiga langkah</h2>
        <Button variant="ghost" size="sm" onClick={onHide}>Sembunyikan</Button>
      </div>
      <ol className="grid divide-y sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {GUIDE_STEPS.map((s, i) => (
          <li key={s.title} className="flex gap-3 p-5">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-brand/10 text-sm font-semibold text-brand tabular-nums">{i + 1}</span>
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm font-medium [&_svg]:size-4 [&_svg]:text-muted-foreground">{s.icon}{s.title}</span>
              <span className="mt-1 block text-sm text-muted-foreground">{s.text}</span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}

function SectionTitle({ icon, title, count }: { icon: ReactNode; title: ReactNode; count: number }) {
  return (
    <div className="mb-3 flex items-center gap-2">
      {icon}
      <h3 className="text-sm font-medium">{title}</h3>
      <span className="text-xs text-muted-foreground">{count} project</span>
    </div>
  )
}

function ProjectCard({ project, summary }: { project: Project; summary?: ProjectSummary }) {
  return (
    <div className="group relative rounded-xl border bg-card p-5 transition-all has-[a:hover]:border-foreground/20 has-[a:hover]:shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {/* Seluruh kartu bisa diklik lewat link ini (after:inset-0); tombol favorit ada di atasnya */}
          <Link href={`/projects/${project.id}`} className="block truncate font-medium after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-ring">
            {project.name}
          </Link>
          <div className="truncate font-mono text-xs text-muted-foreground">{project.path}</div>
        </div>
        <div className="relative z-10 -mt-1 -mr-1 flex items-center gap-0.5">
          <FavoriteButton projectId={project.id} favorite={project.favorite} />
          <ArrowUpRight className="pointer-events-none size-4 shrink-0 text-muted-foreground transition-transform group-has-[a:hover]:-translate-y-0.5 group-has-[a:hover]:translate-x-0.5" />
        </div>
      </div>
      <div className="mt-6 flex items-end justify-between gap-3">
        {summary ? (
          <div className="flex items-center gap-3">
            {summary.engines.length > 0 && (
              <div className="flex gap-1">
                {summary.engines.map(e => <EngineMark key={e} engine={e} size="sm" />)}
              </div>
            )}
            <span className="text-xs text-muted-foreground">
              {summary.databases}/{summary.maxDatabases} database · {formatBytes(summary.sizeBytes)}
            </span>
          </div>
        ) : <Skeleton className="h-6 w-40" />}
        <Badge variant="secondary" className="font-normal">{project.role === 'maintainer' ? 'Maintainer' : 'Developer'}</Badge>
      </div>
    </div>
  )
}

export function ProjectGrid({ projects, byId }: { projects: Project[]; byId: Map<number, ProjectSummary> }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {projects.map(p => <ProjectCard key={p.id} project={p} summary={byId.get(p.id)} />)}
    </div>
  )
}

export function ProjectsPage() {
  const { data } = useMe()
  const { user, projects } = data!
  const summaries = useQuery({ queryKey: ['projects'], queryFn: () => api<{ projects: ProjectSummary[] }>('GET', '/api/projects') })
  const byId = useMemo(() => new Map(summaries.data?.projects.map(s => [s.id, s])), [summaries.data])
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [guideHidden, setGuideHidden] = useState(readGuideHidden)
  const [allContributed, setAllContributed] = useState(false)

  const groups = useMemo(() => groupStats(projects, byId), [projects, byId])

  const all = summaries.data?.projects ?? []
  const totalDbs = all.reduce((s, p) => s + p.databases, 0)
  const totalSize = all.reduce((s, p) => s + p.sizeBytes, 0)
  const limited = all.reduce((s, p) => s + p.limited, 0)

  const q = query.trim().toLowerCase()
  const matching = useMemo(() => projects
    .filter(p => !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)), [projects, q])
  // Favorit lalu project tempat user berkontribusi di atas (tidak ikut pagination), diurutkan menurut pemakaian;
  // sisanya dikelompokkan per grup dan dipaginasi
  const favorites = useMemo(() => matching.filter(p => p.favorite).sort(byUsage(byId)), [matching, byId])
  const contributed = useMemo(() => matching.filter(p => !p.favorite && p.contributed).sort(byUsage(byId)), [matching, byId])
  const filtered = useMemo(() => sortGrouped(matching.filter(p => !p.favorite && !p.contributed), byId), [matching, byId])
  const shownContributed = allContributed ? contributed : contributed.slice(0, CONTRIBUTED_PREVIEW)
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const current = Math.min(page, pages)
  const visible = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE)

  function search(v: string) {
    setQuery(v)
    setPage(1)
  }

  function toggleGuide(hidden: boolean) {
    setGuideHidden(hidden)
    saveGuideHidden(hidden)
  }

  return (
    <>
      <PageHeader title={`Halo, ${user.name.split(' ')[0]}`} description="Ringkasan database di semua project-mu."
        actions={guideHidden && <Button variant="ghost" size="sm" onClick={() => toggleGuide(false)}><Lightbulb />Panduan</Button>} />

      {!guideHidden && <GettingStarted onHide={() => toggleGuide(true)} />}

      {projects.length === 0 ? (
        <EmptyState icon={<FolderGit2 className="size-5" />} title="Belum ada project"
          description="Kamu perlu akses minimal Developer di sebuah project GitLab lab. Minta Maintainer project menambahkanmu, lalu masuk ulang." />
      ) : (
        <>
          <div className="mb-10 grid gap-4 sm:grid-cols-3">
            <StatCard label="Project" value={projects.length} hint="Dengan akses Developer atau lebih" />
            <StatCard label="Database" value={summaries.data ? totalDbs : '…'} hint={limited ? `${limited} terbatas karena quota` : 'Semua dapat ditulisi'} />
            <StatCard label="Total penyimpanan" value={summaries.data ? formatBytes(totalSize) : '…'} hint="Diperbarui tiap 5 menit" />
          </div>

          {groups.some(g => g.path !== '—') && (
            <section className="mb-10">
              <div className="mb-3 flex items-center justify-between gap-3">
                <h2 className="flex items-center gap-2 text-sm font-medium text-muted-foreground"><FolderTree className="size-4" />Grup <span className="text-xs font-normal">{groups.length}</span></h2>
                <Button variant="ghost" size="sm" asChild><Link href="/groups">Semua grup<ChevronRight /></Link></Button>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {groups.slice(0, GROUP_PREVIEW).map(g => <GroupCard key={g.path} group={g} loading={!summaries.data} />)}
              </div>
            </section>
          )}

          <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <h2 className="text-sm font-medium text-muted-foreground">Project</h2>
            <div className="relative sm:w-80">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={query} onChange={e => search(e.target.value)} placeholder="Cari nama atau path project…"
                aria-label="Cari project" className="pr-8 pl-8" />
              {query && (
                <button type="button" onClick={() => search('')} aria-label="Hapus pencarian"
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground">
                  <X className="size-4" />
                </button>
              )}
            </div>
          </div>

          {favorites.length > 0 && (
            <section className="mb-8">
              <SectionTitle icon={<Star className="size-4 fill-current text-amber-500" />} title="Favorit" count={favorites.length} />
              <ProjectGrid projects={favorites} byId={byId} />
            </section>
          )}

          {contributed.length > 0 && (
            <section className="mb-8">
              <SectionTitle icon={<GitCommitHorizontal className="size-4 text-brand" />} title="Kontribusimu" count={contributed.length} />
              <p className="-mt-1.5 mb-3 text-xs text-muted-foreground">Project tempatmu push, membuat merge request, atau issue di GitLab setahun terakhir.</p>
              <ProjectGrid projects={shownContributed} byId={byId} />
              {contributed.length > CONTRIBUTED_PREVIEW && (
                <Button variant="ghost" size="sm" className="mt-3" onClick={() => setAllContributed(v => !v)}>
                  {allContributed ? 'Tampilkan lebih sedikit' : `Tampilkan semua (${contributed.length})`}
                </Button>
              )}
            </section>
          )}

          {matching.length === 0 ? (
            <EmptyState icon={<Search className="size-5" />} title="Tidak ada project yang cocok"
              description={`Tidak ada project dengan nama atau path yang memuat "${query.trim()}".`} />
          ) : filtered.length > 0 && (
            <>
              <div className="space-y-8">
                {groupByParent(visible).map(([group, items]) => (
                  <section key={group}>
                    <div className="mb-3 flex items-center gap-2">
                      <FolderGit2 className="size-4 text-muted-foreground" />
                      {group === '—' ? <h3 className="font-mono text-sm">{group}</h3> : (
                        <h3 className="font-mono text-sm"><Link href={groupHref(group)} className="hover:underline hover:underline-offset-2">{group}</Link></h3>
                      )}
                      <span className="text-xs text-muted-foreground">
                        {filtered.filter(p => parentOf(p.path) === group).length} project
                      </span>
                    </div>
                    <ProjectGrid projects={items} byId={byId} />
                  </section>
                ))}
              </div>
              {pages > 1 && (
                <Pagination page={current} pageSize={PAGE_SIZE} total={filtered.length} unit="project"
                  onPage={p => { setPage(p); window.scrollTo({ top: 0, behavior: 'smooth' }) }} />
              )}
            </>
          )}
        </>
      )}
    </>
  )
}
