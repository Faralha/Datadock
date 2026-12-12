import { useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowLeft, ArrowUp, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react'
import { api, type Engine } from '@/api'
import { ErrorAlert, Mono } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'

type RowsPage = {
  columns: string[]; rows: unknown[][]; page: number; pageSize: number
  total: number | null; totalExact: boolean; hasNext: boolean; sort: string[]; dir: 'asc' | 'desc'
}
const PAGE_SIZES = [25, 50, 100, 200]

// Nilai sel: NULL redup, ObjectId/tanggal Mongo (EJSON) ditampilkan polos, objek/array sebagai JSON ringkas
function Cell({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="text-muted-foreground/60 italic">NULL</span>
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>
    if (typeof v.$oid === 'string') return <>{v.$oid}</>
    if (v.$date !== undefined) return <>{typeof v.$date === 'string' ? v.$date : JSON.stringify(v.$date)}</>
    return <span className="text-muted-foreground">{JSON.stringify(value)}</span>
  }
  if (typeof value === 'boolean') return <span className="text-muted-foreground">{String(value)}</span>
  return <>{String(value)}</>
}

const plain = (v: unknown) => v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v)

export function DataViewer({ dbId, engine, table, onBack }: {
  dbId: string; engine: Engine; table: { schema: string; name: string }; onBack: () => void
}) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [sort, setSort] = useState<{ col: string; dir: 'asc' | 'desc' } | null>(null)
  const params = new URLSearchParams({ table: table.name, page: String(page), pageSize: String(pageSize) })
  if (engine === 'postgres') params.set('schema', table.schema)
  if (sort) { params.set('sort', sort.col); params.set('dir', sort.dir) }
  const q = useQuery({
    queryKey: ['rows', dbId, table.schema, table.name, page, pageSize, sort],
    queryFn: () => api<RowsPage>('GET', `/api/databases/${dbId}/rows?${params}`),
    placeholderData: keepPreviousData,
  })
  const noun = engine === 'mongo' ? 'dokumen' : 'baris'
  const d = q.data
  const pages = d?.total != null ? Math.max(1, Math.ceil(d.total / pageSize)) : null
  const offset = (page - 1) * pageSize

  // Klik header: naik → turun → urutan bawaan (primary key / _id)
  function toggleSort(col: string) {
    setPage(1)
    setSort(s => s?.col !== col ? { col, dir: 'asc' } : s.dir === 'asc' ? { col, dir: 'desc' } : null)
  }

  return (
    <section className="overflow-hidden rounded-xl border bg-card">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft />Semua tabel</Button>
        <Mono className="font-medium">{engine === 'postgres' && table.schema !== 'public' ? `${table.schema}.` : ''}{table.name}</Mono>
        {d && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {d.total === null ? 'jumlah belum diketahui' : `${d.totalExact ? '' : '≈ '}${d.total.toLocaleString('id-ID')} ${noun}`}
          </span>
        )}
        <span className="ml-auto text-xs text-muted-foreground">Hanya baca. Untuk mengubah data, pakai tab Console.</span>
        <Button variant="outline" size="sm" onClick={() => q.refetch()} disabled={q.isFetching}>
          <RefreshCw className={q.isFetching ? 'animate-spin' : ''} />Muat ulang
        </Button>
      </div>

      {q.isLoading ? <div className="p-5"><Skeleton className="h-64" /></div>
        : q.error ? <div className="p-5"><ErrorAlert error={q.error} /></div>
        : d && d.rows.length === 0 ? <p className="p-10 text-center text-sm text-muted-foreground">{page === 1 ? `Belum ada ${noun}.` : `Tidak ada ${noun} di halaman ini.`}</p>
        : d && (
          <div className={cn('max-h-[60vh] overflow-auto', q.isFetching && 'opacity-60 transition-opacity')}>
            <table className="w-full border-separate border-spacing-0 font-mono text-xs">
              <thead className="sticky top-0 z-10 bg-card">
                <tr>
                  <th className="border-b px-3 py-2 text-right font-normal text-muted-foreground">#</th>
                  {d.columns.map(c => {
                    const active = sort?.col === c
                    return (
                      <th key={c} className="border-b p-0 text-left font-medium whitespace-nowrap">
                        <button type="button" onClick={() => toggleSort(c)} title="Urutkan"
                          className={cn('flex w-full items-center gap-1 px-3 py-2 hover:bg-muted/60', active && 'text-foreground')}>
                          {c}
                          {active ? (sort!.dir === 'asc' ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)
                            : !sort && d.sort.includes(c) && <ArrowUp className="size-3 opacity-30" />}
                        </button>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {d.rows.map((r, i) => (
                  <tr key={offset + i} className="hover:bg-muted/40">
                    <td className="border-b px-3 py-1.5 text-right text-muted-foreground tabular-nums">{offset + i + 1}</td>
                    {r.map((v, j) => (
                      <td key={j} className="max-w-[24rem] truncate border-b px-3 py-1.5" title={plain(v)}><Cell value={v} /></td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-sm text-muted-foreground">
        <div className="flex items-center gap-2">
          <span>Per halaman</span>
          <Select value={String(pageSize)} onValueChange={v => { setPageSize(Number(v)); setPage(1) }}>
            <SelectTrigger size="sm" className="w-20"><SelectValue /></SelectTrigger>
            <SelectContent>{PAGE_SIZES.map(n => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        {d && d.rows.length > 0 && (
          <span className="tabular-nums">{noun[0].toUpperCase() + noun.slice(1)} {offset + 1}–{offset + d.rows.length}</span>
        )}
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={page <= 1 || q.isFetching} onClick={() => setPage(p => p - 1)}><ChevronLeft />Sebelumnya</Button>
          <span className="tabular-nums">{page}{pages ? ` / ${d?.totalExact ? '' : '≈'}${pages}` : ''}</span>
          <Button variant="outline" size="sm" disabled={!d?.hasNext || q.isFetching} onClick={() => setPage(p => p + 1)}>Berikutnya<ChevronRight /></Button>
        </div>
      </div>
    </section>
  )
}
