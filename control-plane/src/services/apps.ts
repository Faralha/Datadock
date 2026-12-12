// Kontrol aplikasi di platform deploy MCI: tombol status/log/restart/start/stop menjalankan job ops
// (`mci:ops:<env>:<aksi>` dari component devops/ci-templates/app) dengan token GitLab user sendiri, lalu mengikuti
// job itu untuk menjelaskan apa yang sedang ditunggu: antrean runner, aksi lain di repo yang sama, atau tahap engine.
// Project yang pipeline-nya belum memakai component itu tidak punya job ops, jadi tidak mendapat tombol.
import type { Db } from '../db.ts'
import type { Audit } from '../audit.ts'
import { GitlabError, type Gitlab, type GitlabJob } from '../gitlab.ts'
import type { SessionUser } from './auth.ts'
import { HttpError } from './databases.ts'

export const ENVIRONMENTS = [{ name: 'staging', ref: 'staging' }, { name: 'prod', ref: 'main' }] as const
export const ACTIONS = ['status', 'logs', 'restart', 'start', 'stop'] as const
export type AppAction = (typeof ACTIONS)[number]
export type Phase = 'queued' | 'waiting' | 'running' | 'success' | 'failed' | 'canceled'

// Pipeline terakhir branch dicari sejauh ini; lebih lama dari itu dianggap belum memakai pipeline MCI
const PIPELINES_SCANNED = 5
const DISCOVERY_TTL_MS = 60_000
const SLOW_QUEUE_S = 60
const OUTPUT_LINES = 400
const FINAL = new Set(['success', 'failed', 'canceled', 'skipped'])
const RUNNING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled'])

const jobName = (env: string, action: AppAction) => `mci:ops:${env}:${action}`

// Tahap dari baris `::mci-stage::<key>` yang dicetak engine (mci-deploy ≥ 0.3.0)
const STAGE_MESSAGE: Record<string, string> = {
  verify: 'Memeriksa izin job',
  'waiting-lock': 'Menunggu aksi lain di repo ini selesai',
  pulling: 'Mengunduh image',
  starting: 'Menyalakan container',
  restarting: 'Me-restart container',
  stopping: 'Mematikan container',
  health: 'Menunggu aplikasi sehat (health check)',
  switching: 'Memindahkan traffic',
  'running-job': 'Menjalankan job',
  done: 'Menyelesaikan',
}
const STAGE_RE = /^::mci-stage::([a-z-]+)\s*$/

// Log job GitLab berisi kode warna ANSI dan penanda section; dibuang supaya bisa dibaca sebagai teks biasa
export function cleanTrace(raw: string) {
  return raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/section_(?:start|end):\d+:[^\r\n]*?\r/g, '')
    .split('\n')
    .map(l => l.replace(/\r$/, '').split('\r').pop()!)
}

// Keluaran engine saja: setelah baris skrip terakhir (`$ ...`) sampai GitLab mulai membereskan job, tanpa penanda
// tahap dan baris progres `==>` yang menyertainya (sudah tampil sebagai tahap)
export function engineOutput(lines: string[]) {
  let start = -1
  lines.forEach((l, i) => { if (l.startsWith('$ ')) start = i })
  const out: string[] = []
  let afterStage = false
  for (const l of lines.slice(start + 1)) {
    if (/^(Running after_script|Cleaning up project directory|Uploading artifacts|Job succeeded|ERROR: Job failed)/.test(l)) break
    const stage = STAGE_RE.test(l)
    if (!stage && !(afterStage && l.startsWith('==> '))) out.push(l)
    afterStage = stage
  }
  while (out.length && !out[out.length - 1].trim()) out.pop()
  return out.slice(-OUTPUT_LINES).join('\n')
}

// Tahap terakhir yang dilaporkan engine, dengan baris `==>` sesudahnya sebagai detail
export function lastStage(lines: string[]) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = STAGE_RE.exec(lines[i])
    if (m) {
      const next = lines[i + 1]?.startsWith('==> ') ? lines[i + 1].slice(4) : null
      return { key: m[1], detail: next }
    }
  }
  return null
}

export type ActionView = {
  phase: Phase; done: boolean; message: string; detail: string | null; stage: string | null
  queuedSeconds: number | null; durationSeconds: number | null; output: string | null
}

const secondsSince = (iso: string, now: number) => Math.max(0, Math.round((now - Date.parse(iso)) / 1000))

// Status job GitLab + log → apa yang ditampilkan ke developer
export function describeJob(job: GitlabJob, trace: string | null, action: AppAction, now = Date.now()): ActionView {
  const lines = trace ? cleanTrace(trace) : []
  const base = { detail: null, stage: null, output: null, queuedSeconds: job.queued_duration !== null ? Math.round(job.queued_duration) : null,
    durationSeconds: job.duration !== null ? Math.round(job.duration) : job.started_at ? secondsSince(job.started_at, now) : null }
  switch (job.status) {
    case 'created': case 'waiting_for_resource': case 'preparing': case 'scheduled':
      return { ...base, phase: 'queued', done: false, message: 'Menyiapkan job di GitLab' }
    case 'pending': {
      const queued = job.queued_duration !== null ? Math.round(job.queued_duration) : secondsSince(job.created_at, now)
      return { ...base, phase: 'queued', done: false, queuedSeconds: queued, message: `Antre menunggu runner deploy (${queued} detik)`,
        detail: queued >= SLOW_QUEUE_S ? 'Runner deploy sedang sibuk menjalankan job lain atau tidak aktif. Kalau lebih dari beberapa menit, hubungi DevOps.' : null }
    }
    case 'running': {
      const st = lastStage(lines)
      if (!st) return { ...base, phase: 'running', done: false, message: 'Runner menjalankan job' }
      return { ...base, phase: st.key === 'waiting-lock' ? 'waiting' : 'running', done: false, stage: st.key,
        message: STAGE_MESSAGE[st.key] ?? st.key, detail: st.detail }
    }
    case 'success': {
      const output = action === 'status' || action === 'logs' ? engineOutput(lines) : null
      return { ...base, phase: 'success', done: true, output, message: `Selesai dalam ${base.durationSeconds ?? 0} detik` }
    }
    case 'failed': {
      const output = engineOutput(lines)
      const error = output.split('\n').find(l => l.startsWith('ERROR: '))?.slice(7) ?? null
      return { ...base, phase: 'failed', done: true, output: output || null, message: 'Gagal', detail: error ?? 'Lihat log job di GitLab.' }
    }
    default:
      return { ...base, phase: 'canceled', done: true, message: job.status === 'skipped' ? 'Dilewati GitLab' : 'Dibatalkan' }
  }
}

type ActionRow = {
  id: string; project_id: number; environment: string; action: AppAction; job_id: number; job_url: string
  requested_by: number | null; requested_by_username: string | null; created_at: string; status: string
}
type Discovery = { pipeline: { id: number; sha: string } | null; jobs: Map<string, GitlabJob> }

export function createAppService(deps: { db: Db; gitlab: Gitlab; audit: Audit }) {
  const { db, gitlab, audit } = deps
  const cache = new Map<string, { at: number; value: Discovery }>()

  // GitLab yang memutuskan izin: job prod hanya ada di pipeline main dan hanya boleh dijalankan yang boleh merge ke main
  function gitlabError(e: unknown, ref: string): never {
    if (e instanceof GitlabError) {
      if (e.status === 401) throw new HttpError(401, 'izin GitLab DataDock sudah tidak berlaku, login ulang', { relogin: true })
      if (e.status === 403) throw new HttpError(403, `GitLab menolak: kamu tidak boleh menjalankan job di branch ${ref}`)
      if (e.status === 404) throw new HttpError(404, 'project atau job tidak ditemukan di GitLab')
    }
    throw e
  }

  // Job ops di pipeline terakhir branch yang memilikinya. Pipeline lama (sebelum pindah ke platform) tidak punya job ini.
  async function discover(token: string, projectId: number, env: (typeof ENVIRONMENTS)[number], fresh = false): Promise<Discovery> {
    const key = `${projectId}:${env.name}`
    const hit = cache.get(key)
    if (!fresh && hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.value
    let value: Discovery = { pipeline: null, jobs: new Map() }
    try {
      for (const p of await gitlab.pipelines(token, projectId, env.ref, PIPELINES_SCANNED)) {
        const jobs = (await gitlab.pipelineJobs(token, projectId, p.id)).filter(j => j.name.startsWith(`mci:`))
        if (jobs.some(j => j.name.startsWith(`mci:ops:${env.name}:`))) {
          value = { pipeline: { id: p.id, sha: p.sha }, jobs: new Map(jobs.map(j => [j.name, j])) }
          break
        }
      }
    } catch (e) { gitlabError(e, env.ref) }
    cache.set(key, { at: Date.now(), value })
    return value
  }

  const envOf = (name: string) => {
    const env = ENVIRONMENTS.find(e => e.name === name)
    if (!env) throw new HttpError(400, `environment harus salah satu dari: ${ENVIRONMENTS.map(e => e.name).join(', ')}`)
    return env
  }

  const getRow = (id: string) => db.query(`SELECT a.*, u.username AS requested_by_username FROM app_actions a
    LEFT JOIN users u ON u.id = a.requested_by WHERE a.id = ?`).get(id) as ActionRow | null

  async function view(token: string, row: ActionRow) {
    const env = envOf(row.environment)
    let job: GitlabJob, trace: string | null = null
    try {
      job = await gitlab.job(token, row.project_id, row.job_id)
      if (job.status === 'running' || FINAL.has(job.status)) trace = await gitlab.jobTrace(token, row.project_id, row.job_id)
    } catch (e) { gitlabError(e, env.ref) }
    const v = describeJob(job, trace, row.action)
    if (v.done && row.status === 'active') {
      db.query(`UPDATE app_actions SET status = ?, finished_at = datetime('now') WHERE id = ?`)
        .run(v.phase === 'success' ? 'success' : v.phase === 'failed' ? 'failed' : 'canceled', row.id)
    }
    return {
      id: row.id, environment: row.environment, action: row.action, jobUrl: row.job_url,
      requestedBy: row.requested_by_username, createdAt: row.created_at, ...v,
    }
  }

  return {
    get: getRow,

    // Per environment: apakah pipeline branch-nya sudah memakai pipeline MCI, tombol apa saja yang ada, dan aksi yang
    // sedang berjalan (kalau ada) supaya tombol dikunci selama itu
    async overview(token: string, projectId: number) {
      return Promise.all(ENVIRONMENTS.map(async env => {
        const d = await discover(token, projectId, env)
        const deploy = d.jobs.get(`mci:deploy:${env.name}`)
        const active = db.query(`SELECT id FROM app_actions WHERE project_id = ? AND environment = ? AND status = 'active'
          ORDER BY created_at DESC LIMIT 1`).get(projectId, env.name) as { id: string } | null
        return {
          name: env.name, ref: env.ref, onboarded: d.pipeline !== null,
          pipeline: d.pipeline,
          deploy: deploy ? { status: deploy.status, finishedAt: deploy.finished_at, webUrl: deploy.web_url } : null,
          actions: Object.fromEntries(ACTIONS.map(a => [a, d.jobs.has(jobName(env.name, a))])) as Record<AppAction, boolean>,
          activeActionId: active?.id ?? null,
        }
      }))
    },

    async trigger(user: SessionUser, token: string, projectId: number, envName: string, action: string, ip: string | null) {
      const env = envOf(envName)
      if (!(ACTIONS as readonly string[]).includes(action)) throw new HttpError(400, `aksi harus salah satu dari: ${ACTIONS.join(', ')}`)
      const act = action as AppAction

      // Satu aksi per environment pada satu waktu; klik berulang tidak menambah antrean
      const active = db.query(`SELECT id FROM app_actions WHERE project_id = ? AND environment = ? AND status = 'active'
        ORDER BY created_at DESC LIMIT 1`).get(projectId, env.name) as { id: string } | null
      if (active) {
        const v = await view(token, getRow(active.id)!)
        if (!v.done) throw new HttpError(409, `${v.action} di ${env.name} masih berjalan`, { actionId: active.id })
      }

      const d = await discover(token, projectId, env, true)
      if (!d.pipeline) {
        throw new HttpError(409, `branch ${env.ref} belum memakai pipeline MCI (component devops/ci-templates/app), jadi tidak ada job untuk ${act}`)
      }
      const job = d.jobs.get(jobName(env.name, act))
      if (!job) throw new HttpError(409, `job ${jobName(env.name, act)} tidak ada di pipeline terakhir ${env.ref}; perbarui component ke versi terbaru`)

      if (job.status !== 'manual' && !FINAL.has(job.status) && !RUNNING.has(job.status)) {
        throw new HttpError(409, `job ${job.name} berstatus ${job.status} dan tidak bisa dijalankan`)
      }
      let started: GitlabJob
      try {
        // Job manual yang belum pernah jalan di-play; yang sudah selesai di-retry (job baru); yang masih berjalan
        // (mis. diklik dari GitLab) cukup diikuti
        started = job.status === 'manual' ? await gitlab.playJob(token, projectId, job.id)
          : FINAL.has(job.status) ? await gitlab.retryJob(token, projectId, job.id)
          : job
      } catch (e) {
        audit.log({ actor: user, action: 'app.action', target: `project:${projectId}`, projectId, result: e instanceof GitlabError && e.status === 403 ? 'denied' : 'error', ip,
          detail: { environment: env.name, action: act, error: (e as Error).message } })
        gitlabError(e, env.ref)
      }
      cache.delete(`${projectId}:${env.name}`)
      const id = crypto.randomUUID()
      db.query(`INSERT INTO app_actions (id, project_id, environment, action, job_id, job_url, requested_by) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(id, projectId, env.name, act, started.id, started.web_url, user.id)
      audit.log({ actor: user, action: 'app.action', target: `project:${projectId}`, projectId, result: 'ok', ip,
        detail: { environment: env.name, action: act, job: started.id } })
      return view(token, getRow(id)!)
    },

    view,
  }
}
export type AppService = ReturnType<typeof createAppService>
