// Kontrol aplikasi (APP_CONTROL): tombol menjalankan job ops MCI dengan token GitLab user, lalu mengikuti statusnya
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { createTestContext, randomProjectId } from './helpers.ts'

let t: Awaited<ReturnType<typeof createTestContext>>
const P = randomProjectId(), LEGACY = P + 1
const DEV = 41, MAINT = 42, OUTSIDER = 43
const cookies: Record<number, string> = {}
const OPS = (env: string) => ['status', 'logs', 'restart', 'start', 'stop'].map(a => ({ name: `mci:ops:${env}:${a}`, status: 'manual' }))

beforeAll(async () => {
  t = await createTestContext({ APP_CONTROL: 'true' })
  const g = t.gitlab
  g.addUser(DEV, 'dev4'); g.addUser(MAINT, 'maint4'); g.addUser(OUTSIDER, 'luar4')
  g.addProject(P, 'lab/app-baru'); g.addProject(LEGACY, 'lab/app-lama')
  for (const pid of [P, LEGACY]) { g.setMember(pid, DEV, 30); g.setMember(pid, MAINT, 40) }
  // Project yang sudah memakai component MCI; pipeline terbaru staging tidak punya job ops (mis. [skip ci] lama)
  g.addPipeline(P, 'staging', [{ name: 'mci:build', status: 'success' }, { name: 'mci:deploy:staging', status: 'success' }, ...OPS('staging')])
  g.addPipeline(P, 'staging', [{ name: 'lint', status: 'success' }])
  g.addPipeline(P, 'main', [{ name: 'mci:deploy:prod', status: 'success' }, ...OPS('prod')])
  // Project dengan pipeline lama: environment staging/prod ada, tapi tanpa job mci:ops
  g.addPipeline(LEGACY, 'staging', [{ name: 'deploy_staging', status: 'success' }])
  for (const u of [DEV, MAINT, OUTSIDER]) cookies[u] = await t.login(u)
})

afterAll(async () => { await t.close() })

const overview = (pid: number, who = DEV) => t.call('GET', `/api/projects/${pid}/apps`, { cookie: cookies[who] })
const act = (pid: number, env: string, action: string, who = DEV) =>
  t.call('POST', `/api/projects/${pid}/apps/${env}/actions`, { cookie: cookies[who], body: { action } })

describe('kontrol aplikasi', () => {
  test('hanya project yang memakai pipeline MCI yang dapat tombol', async () => {
    const r = await overview(P)
    expect(r.status).toBe(200)
    const staging = r.data.environments.find((e: any) => e.name === 'staging')
    expect(staging).toMatchObject({ onboarded: true, ref: 'staging', deploy: { status: 'success' } })
    expect(staging.actions).toEqual({ status: true, logs: true, restart: true, start: true, stop: true })
    const legacy = await overview(LEGACY)
    expect(legacy.data.environments.every((e: any) => !e.onboarded && !e.actions.restart)).toBe(true)
    const refused = await act(LEGACY, 'staging', 'restart')
    expect(refused.status).toBe(409)
    expect(refused.data.error).toContain('belum memakai pipeline MCI')
  })

  test('restart: antre, menunggu lock, tahap health, selesai; klik kedua ditolak selama berjalan', async () => {
    const r = await act(P, 'staging', 'restart')
    expect(r.status).toBe(201)
    expect(r.data).toMatchObject({ action: 'restart', environment: 'staging', phase: 'queued', done: false, requestedBy: 'dev4' })
    const job = t.gitlab.latestJob(P, 'mci:ops:staging:restart')!

    const again = await act(P, 'staging', 'status')
    expect(again.status).toBe(409)
    expect(again.data.actionId).toBe(r.data.id)

    const poll = async () => (await t.call('GET', `/api/app-actions/${r.data.id}`, { cookie: cookies[DEV] })).data
    t.gitlab.updateJob(job.id, { status: 'running', started_at: new Date().toISOString(),
      trace: '$ set -e\n::mci-stage::verify\n::mci-stage::waiting-lock\n==> waiting for apply of app-baru by maint4 (job 9, since x) to finish in app-baru\n' })
    expect(await poll()).toMatchObject({ phase: 'waiting', message: 'Menunggu aksi lain di repo ini selesai' })
    t.gitlab.updateJob(job.id, { trace: job.trace + '::mci-stage::restarting\n==> restart c\n::mci-stage::health\n==> waiting for c\n' })
    expect(await poll()).toMatchObject({ phase: 'running', stage: 'health' })
    t.gitlab.updateJob(job.id, { status: 'success', duration: 7 })
    expect(await poll()).toMatchObject({ phase: 'success', done: true, message: 'Selesai dalam 7 detik' })

    // Selesai → boleh lagi; job yang sudah selesai di-retry menjadi job baru
    const next = await act(P, 'staging', 'restart')
    expect(next.status).toBe(201)
    expect(t.gitlab.latestJob(P, 'mci:ops:staging:restart')!.id).not.toBe(job.id)
    t.gitlab.updateJob(t.gitlab.latestJob(P, 'mci:ops:staging:restart')!.id, { status: 'canceled' })
    await t.call('GET', `/api/app-actions/${next.data.id}`, { cookie: cookies[DEV] })
  })

  test('prod: GitLab yang menolak Developer di branch terlindung; Maintainer boleh', async () => {
    const denied = await act(P, 'prod', 'restart', DEV)
    expect(denied.status).toBe(403)
    expect(denied.data.error).toContain('branch main')
    const ok = await act(P, 'prod', 'status', MAINT)
    expect(ok.status).toBe(201)
    const audit = t.ctx.db.query(`SELECT result FROM audit_events WHERE action = 'app.action' AND project_id = ? ORDER BY id`).all(P) as { result: string }[]
    expect(audit.map(a => a.result)).toContain('denied')
  })

  test('bukan anggota project tidak bisa melihat atau menjalankan', async () => {
    expect((await overview(P, OUTSIDER)).status).toBe(404)
    expect((await act(P, 'staging', 'restart', OUTSIDER)).status).toBe(404)
  })

  test('token GitLab diperbarui saat kedaluwarsa; refresh gagal → minta login ulang', async () => {
    const idHash = new Bun.CryptoHasher('sha256').update(decodeURIComponent(cookies[DEV].split('=')[1])).digest('hex')
    t.ctx.db.query(`UPDATE sessions SET gitlab_token_expires_at = datetime('now', '-1 minute') WHERE id_hash = ?`).run(idHash)
    expect((await overview(P)).status).toBe(200)
    const row = t.ctx.db.query(`SELECT gitlab_token_expires_at AS e FROM sessions WHERE id_hash = ?`).get(idHash) as { e: string }
    expect(Date.parse(row.e.replace(' ', 'T') + 'Z')).toBeGreaterThan(Date.now())

    t.ctx.db.query(`UPDATE sessions SET gitlab_token_expires_at = datetime('now', '-1 minute') WHERE id_hash = ?`).run(idHash)
    t.gitlab.expireRefreshTokens()
    const r = await overview(P)
    expect(r.status).toBe(401)
    expect(r.data.relogin).toBe(true)
  })
})
