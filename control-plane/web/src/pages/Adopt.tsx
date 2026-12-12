import { useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation } from 'wouter'
import { toast } from 'sonner'
import { CircleAlert, CircleCheck, CircleX, ShieldAlert } from 'lucide-react'
import { api, type DatabaseInfo } from '@/api'
import { ENV_EXAMPLES, ENV_RE, ErrorAlert, Mono, NAME_EXAMPLES, NAME_RE, PageHeader, Suggestions } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { cn } from '@/lib/utils'

type Finding = { level: 'block' | 'warn'; message: string }
type AdoptResponse = {
  adopted?: boolean; findings: Finding[]; database?: DatabaseInfo
  ciFailed?: number | null; backup?: { status: string; error: string | null }
}
const EMPTY = {
  project: '', environment: 'prod', name: 'app', database: '', user: '', password: '', rootUser: 'postgres', rootPassword: '', ciVariables: false,
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

function Card({ title, description, children }: { title: string; description: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border bg-card">
      <div className="border-b px-5 py-4">
        <h2 className="text-sm font-semibold">{title}</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="grid gap-5 p-5 sm:grid-cols-2">{children}</div>
    </section>
  )
}

function Findings({ findings }: { findings: Finding[] }) {
  const blocked = findings.filter(f => f.level === 'block')
  if (findings.length === 0) {
    return <Alert><CircleCheck className="text-emerald-600" /><AlertDescription>Semua pemeriksaan lolos. Database siap diadopsi.</AlertDescription></Alert>
  }
  return (
    <section className="rounded-xl border bg-card">
      <div className="border-b px-5 py-3 text-sm font-medium">
        {blocked.length ? `${blocked.length} hal harus diperbaiki dulu` : 'Lolos dengan peringatan'}
      </div>
      <ul className="divide-y">
        {findings.map(f => (
          <li key={f.message} className="flex gap-3 px-5 py-3 text-sm">
            {f.level === 'block'
              ? <CircleX className="mt-0.5 size-4 shrink-0 text-destructive" />
              : <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />}
            <span>{f.message}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function AdminAdoptPage() {
  const qc = useQueryClient()
  const [, navigate] = useLocation()
  const projects = useQuery({ queryKey: ['admin-projects'], queryFn: () => api<{ id: number; path: string; name: string }[]>('GET', '/api/admin/projects') })
  const [v, setV] = useState(EMPTY)
  const [checked, setChecked] = useState<Finding[] | null>(null)
  const [accepted, setAccepted] = useState(false)

  // Cocok dengan path lengkap, atau dengan nama project bila nama itu hanya ada di satu grup
  const project = useMemo(() => {
    const q = v.project.trim()
    const byPath = projects.data?.find(p => p.path === q)
    if (byPath || !q) return byPath
    const byName = projects.data?.filter(p => p.name === q) ?? []
    return byName.length === 1 ? byName[0] : undefined
  }, [projects.data, v.project])
  // Setiap perubahan isian membatalkan hasil pemeriksaan sebelumnya
  const set = <K extends keyof typeof EMPTY>(k: K, value: (typeof EMPTY)[K]) => {
    setV(prev => ({ ...prev, [k]: value }))
    setChecked(null)
    setAccepted(false)
  }
  const body = () => ({
    projectId: project?.id, environment: v.environment, name: v.name, database: v.database.trim(), user: v.user.trim(),
    password: v.password, rootUser: v.rootUser.trim(), rootPassword: v.rootPassword, ciVariables: v.ciVariables,
  })

  const check = useMutation({
    mutationFn: () => api<AdoptResponse>('POST', '/api/admin/adopt', { ...body(), check: true }),
    onSuccess: r => setChecked(r.findings),
  })
  const adopt = useMutation({
    mutationFn: () => api<AdoptResponse>('POST', '/api/admin/adopt', { ...body(), acceptWarnings: true }),
    onSuccess: r => {
      if (!r.adopted || !r.database) { setChecked(r.findings); return }
      qc.invalidateQueries({ queryKey: ['project', r.database.projectId] })
      qc.invalidateQueries({ queryKey: ['projects'] })
      toast.success(`${r.database.name} diadopsi`, {
        description: r.backup?.status === 'ok' ? 'Backup pertama berhasil. Rotasi password dikunci.' : `Backup pertama gagal: ${r.backup?.error}`,
      })
      setV(EMPTY)
      navigate(`/databases/${r.database.id}`)
    },
  })

  const filled = !!project && ENV_RE.test(v.environment) && NAME_RE.test(v.name) && !!v.database.trim() && !!v.user.trim()
    && !!v.password && !!v.rootUser.trim() && !!v.rootPassword
  const blocked = checked?.some(f => f.level === 'block') ?? true
  const warned = checked?.some(f => f.level === 'warn') ?? false
  const canAdopt = checked !== null && !blocked && (!warned || accepted) && !adopt.isPending

  return (
    <>
      <PageHeader title="Adopsi database"
        description="Ambil alih database PostgreSQL yang sudah ada di server ke sebuah project. Nama, user, password, dan datanya tidak berubah." />

      <form className="space-y-6" autoComplete="off" onSubmit={e => { e.preventDefault(); if (filled) check.mutate() }}>
        <Card title="Database lama" description="Database dan user yang sudah dipakai aplikasi. Password dipakai untuk memastikan login berhasil, lalu disimpan terenkripsi.">
          <Field id="database" label="Nama database">
            <Input id="database" value={v.database} onChange={e => set('database', e.target.value)} placeholder="presensi_lama" className="font-mono" />
          </Field>
          <Field id="user" label="User">
            <Input id="user" value={v.user} onChange={e => set('user', e.target.value)} placeholder="presensi_app" className="font-mono" />
          </Field>
          <Field id="password" label="Password user" hint="Tidak diubah oleh adopsi.">
            <Input id="password" type="password" autoComplete="new-password" value={v.password} onChange={e => set('password', e.target.value)} />
          </Field>
        </Card>

        <Card title="Tujuan di DataDock" description="Project dan nama database di DataDock. Nama menentukan prefiks CI/CD variable bila dibuat.">
          <Field id="project" label="Project" hint={
            project ? <>Dipilih: <Mono>{project.path}</Mono></>
              : v.project.trim() ? 'Belum cocok dengan project mana pun. Pilih salah satu dari daftar yang muncul saat mengetik.'
                : 'Mulai ketik nama atau path project, daftar project yang cocok akan muncul untuk dipilih.'
          }>
            <Input id="project" list="adopt-projects" value={v.project} onChange={e => set('project', e.target.value)}
              placeholder="Ketik nama project, mis. sistem-presensi" className="font-mono" />
            <datalist id="adopt-projects">{projects.data?.map(p => <option key={p.id} value={p.path}>{p.name}</option>)}</datalist>
          </Field>
          <div className="hidden sm:block" />
          <Field id="environment" label="Environment" hint="Samakan dengan environment GitLab project.">
            <Input id="environment" value={v.environment} onChange={e => set('environment', e.target.value.toLowerCase())} aria-invalid={!ENV_RE.test(v.environment)} />
            <Suggestions values={ENV_EXAMPLES} current={v.environment} onPick={x => set('environment', x)} />
          </Field>
          <Field id="name" label="Nama" hint="Huruf kecil, angka, atau _.">
            <Input id="name" value={v.name} onChange={e => set('name', e.target.value.toLowerCase())} aria-invalid={!NAME_RE.test(v.name)} />
            <Suggestions values={NAME_EXAMPLES} current={v.name} onPick={x => set('name', x)} />
          </Field>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 sm:col-span-2">
            <input type="checkbox" className="mt-0.5 size-4 accent-[var(--brand)]" checked={v.ciVariables} onChange={e => set('ciVariables', e.target.checked)} />
            <span className="text-sm">
              <span className="block font-medium">Buat CI/CD variable DataDock</span>
              <span className="block text-muted-foreground">
                Membuat <Mono>{(v.name || 'nama').toUpperCase()}_DATABASE_URL</Mono>, <Mono>{(v.name || 'nama').toUpperCase()}_DB_PASSWORD</Mono>, dan lainnya.
                Biarkan mati bila pipeline sudah punya credential sendiri. Adopsi ditolak bila nama variable itu sudah ada di project.
              </span>
            </span>
          </label>
        </Card>

        <Card title="Akun root PostgreSQL" description="Superuser instance (biasanya postgres). Dipakai sekali untuk pemeriksaan dan satu GRANT, tidak disimpan dan tidak dicatat.">
          <Field id="rootUser" label="User root">
            <Input id="rootUser" value={v.rootUser} onChange={e => set('rootUser', e.target.value)} className="font-mono" />
          </Field>
          <Field id="rootPassword" label="Password root">
            <Input id="rootPassword" type="password" autoComplete="new-password" value={v.rootPassword} onChange={e => set('rootPassword', e.target.value)} />
          </Field>
        </Card>

        <ErrorAlert error={check.error ?? adopt.error} />
        {checked && <Findings findings={checked} />}
        {checked && !blocked && warned && (
          <label className="flex cursor-pointer items-start gap-3 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 accent-[var(--brand)]" checked={accepted} onChange={e => setAccepted(e.target.checked)} />
            <span>Saya sudah membaca peringatan di atas dan tetap ingin mengadopsi database ini.</span>
          </label>
        )}

        <div className={cn('flex flex-wrap items-center justify-end gap-3 border-t pt-6')}>
          <p className="mr-auto flex items-center gap-2 text-xs text-muted-foreground">
            <ShieldAlert className="size-4" />Setelah diadopsi, rotasi password dikunci sampai admin membukanya.
          </p>
          <Button type="submit" variant="outline" disabled={!filled || check.isPending}>{check.isPending ? 'Memeriksa…' : 'Periksa'}</Button>
          <Button type="button" disabled={!canAdopt} onClick={() => adopt.mutate()}>{adopt.isPending ? 'Mengadopsi…' : 'Adopsi database'}</Button>
        </div>
      </form>
    </>
  )
}
