// HTTP API control plane (Elysia). Role platform diturunkan dari access level GitLab (Kebijakan: pemetaan role).
import { Elysia } from 'elysia'
import { join, resolve, sep } from 'node:path'
import type { Config } from './config.ts'
import type { Db } from './db.ts'
import type { Audit } from './audit.ts'
import type { Engines } from './engines/index.ts'
import type { AuthService, SessionUser } from './services/auth.ts'
import type { DatabaseService, DatabaseRow } from './services/databases.ts'
import { HttpError } from './services/databases.ts'
import type { BackupService } from './services/backups.ts'
import type { Scheduler } from './scheduler.ts'
import type { Role } from './gitlab.ts'
import type { CiVariableService } from './services/ci-variables.ts'
import type { ConsoleService } from './services/console.ts'
import type { AppService } from './services/apps.ts'
import type { ObjectService } from './services/objects.ts'
import { adoptDatabase, checkAdoption, rootUrlFor, type AdoptContext, type AdoptInput } from './adopt.ts'

export type AppDeps = {
  cfg: Config; db: Db; audit: Audit; engines: Engines; auth: AuthService
  databases: DatabaseService; backups: BackupService; scheduler: Scheduler
  ci: CiVariableService; console: ConsoleService; adoption: AdoptContext; apps: AppService; objects: ObjectService
}

const COOKIE = 'dd_session'
const WEB_DIR = resolve(import.meta.dir, '../web/dist')
// connect-src: origin S3 (URL presigned) ditambahkan bila engine s3 aktif, untuk unggah file dari browser
const securityHeaders = (s3Origin: string | null) => ({
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'${s3Origin ? ' ' + s3Origin : ''}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
})
const RANK: Record<Role, number> = { developer: 1, maintainer: 2 }

export function createApp(deps: AppDeps) {
  const { cfg, db, audit, engines, auth, databases, backups, scheduler, ci, console: queryConsole, adoption, apps, objects } = deps
  const origin = new URL(cfg.publicUrl).origin
  const s3 = cfg.engines.s3?.s3
  const SECURITY_HEADERS = securityHeaders(s3 ? new URL(s3.publicUrl ?? s3.endpoint).origin : null)

  const clientIp = (request: Request, server: any) =>
    (cfg.trustProxy ? request.headers.get('x-forwarded-for')?.split(',')[0].trim() : undefined)
      ?? server?.requestIP?.(request)?.address ?? null

  // Admin platform diperlakukan setara Maintainer di semua project
  function requireRole(user: SessionUser | null, projectId: number, min: Role, ip: string | null, action?: string): Role {
    if (!user) throw new HttpError(401, 'belum login')
    if (user.isAdmin) {
      if (!db.query(`SELECT 1 FROM projects WHERE id = ?`).get(projectId)) throw new HttpError(404, 'project tidak ditemukan')
      return 'maintainer'
    }
    const role = auth.roleIn(user.id, projectId)
    if (!role) throw new HttpError(404, 'project tidak ditemukan')
    if (RANK[role] < RANK[min]) {
      if (action) audit.log({ actor: user, action, target: `project:${projectId}`, projectId, result: 'denied', ip, detail: { role, required: min } })
      throw new HttpError(403, `butuh role ${min} (role kamu: ${role})`)
    }
    return role
  }

  function loadDatabase(id: string): DatabaseRow {
    const row = databases.get(id)
    if (!row || row.status === 'deleted' || row.status === 'failed') throw new HttpError(404, 'database tidak ditemukan')
    return row
  }

  // Console, penampil data, dan skema hanya untuk engine database; bucket s3 dibuka dengan klien S3
  function requireQueryable(row: DatabaseRow) {
    if (row.engine === 's3') throw new HttpError(400, 'console dan penampil data tidak tersedia untuk object storage; pakai klien S3 (aws-cli, rclone, minio-go)')
    return row
  }

  function requireAdmin(user: SessionUser | null) {
    if (!user) throw new HttpError(401, 'belum login')
    if (!user.isAdmin) throw new HttpError(403, 'khusus admin platform')
    return user
  }

  // Project yang terlihat user (admin: semua project, setara Maintainer bila bukan anggota), dengan favorit,
  // kunjungan terakhir, dan kontribusi GitLab milik user ini
  function userProjects(user: SessionUser) {
    const prefs = `LEFT JOIN project_prefs f ON f.project_id = p.id AND f.user_id = $uid`
    const cols = `p.id, p.path, p.name, COALESCE(f.favorite, 0) AS favorite, f.last_visited_at AS lastVisitedAt,
      EXISTS (SELECT 1 FROM user_contributions c WHERE c.user_id = $uid AND c.project_id = p.id) AS contributed`
    const rows = (user.isAdmin
      ? db.query(`SELECT ${cols}, COALESCE(m.role, 'maintainer') AS role FROM projects p
          LEFT JOIN memberships m ON m.project_id = p.id AND m.user_id = $uid ${prefs} ORDER BY p.path`).all({ uid: user.id })
      : db.query(`SELECT ${cols}, m.role FROM memberships m JOIN projects p ON p.id = m.project_id ${prefs}
          WHERE m.user_id = $uid ORDER BY p.path`).all({ uid: user.id })) as
      { id: number; path: string; name: string; role: Role; favorite: number; lastVisitedAt: string | null; contributed: number }[]
    return rows.map(r => ({ ...r, favorite: r.favorite === 1, contributed: r.contributed === 1 }))
  }

  function setPref(userId: number, projectId: number, set: 'favorite = $v' | 'last_visited_at = $v', v: number | string) {
    db.query(`INSERT INTO project_prefs (user_id, project_id) VALUES ($u, $p) ON CONFLICT DO NOTHING`).run({ u: userId, p: projectId })
    db.query(`UPDATE project_prefs SET ${set} WHERE user_id = $u AND project_id = $p`).run({ u: userId, p: projectId, v })
  }

  function requireAppControl() {
    if (!cfg.appControl) throw new HttpError(404, 'kontrol aplikasi tidak aktif (APP_CONTROL)')
  }

  const projectId = (s: string) => {
    const n = Number(s)
    if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, 'id project tidak valid')
    return n
  }

  return new Elysia()
    .onRequest(({ set }) => { Object.assign(set.headers, SECURITY_HEADERS) })
    .error({ HttpError })
    .onError(({ code, error, set }) => {
      if (error instanceof HttpError) {
        set.status = error.status
        return { error: error.message, ...error.extra }
      }
      if (code === 'NOT_FOUND') { set.status = 404; return { error: 'tidak ditemukan' } }
      if (code === 'PARSE' || code === 'VALIDATION') { set.status = 400; return { error: 'request tidak valid' } }
      console.error(error)
      set.status = 500
      return { error: 'kesalahan internal' }
    })
    // CSRF: request yang mengubah state wajib dari origin web UI sendiri
    .onBeforeHandle(({ request }) => {
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return
      if (request.headers.get('origin') !== origin) throw new HttpError(403, 'origin tidak diizinkan')
    })
    .derive(({ cookie, request, server }) => ({
      user: auth.sessionUser(cookie[COOKIE]?.value as string | undefined),
      ip: clientIp(request, server),
    }))

    .get('/health', async ({ set }) => {
      const results = await Promise.all(Object.values(engines).map(async e => {
        try {
          await Promise.race([e.ping(), Bun.sleep(2000).then(() => { throw new Error('timeout') })])
          return [e.engine, 'up'] as const
        } catch {
          return [e.engine, 'down'] as const
        }
      }))
      const ok = results.every(([, s]) => s === 'up')
      if (!ok) set.status = 503
      return { ok, engines: Object.fromEntries(results) }
    })

    // --- Auth (FR-01)
    .get('/auth/login', ({ redirect }) => redirect(auth.startLogin(), 302))
    .get('/auth/callback', async ({ query, cookie, ip, redirect, set }) => {
      try {
        const { sessionToken, expires } = await auth.finishLogin(String(query.code ?? ''), String(query.state ?? ''), ip)
        cookie[COOKIE].set({ value: sessionToken, httpOnly: true, secure: cfg.cookieSecure, sameSite: 'lax', path: '/', expires })
        return redirect('/', 302)
      } catch (e: any) {
        audit.log({ actor: null, action: 'auth.login', result: 'error', ip, detail: { error: e.message } })
        set.status = 400
        return { error: `login gagal: ${e.message}` }
      }
    })
    .post('/auth/logout', ({ cookie, user, ip }) => {
      auth.logout(cookie[COOKIE]?.value as string | undefined)
      cookie[COOKIE].remove()
      if (user) audit.log({ actor: user, action: 'auth.logout', result: 'ok', ip })
      return { ok: true }
    })

    // --- Project dan database
    .get('/api/me', ({ user }) => {
      if (!user) throw new HttpError(401, 'belum login')
      return { user, projects: userProjects(user), gitlabUrl: cfg.gitlab.url, appControl: cfg.appControl, dozzleUrl: cfg.dozzleUrl ?? null }
    })
    // Ringkasan semua project user untuk dashboard: satu request, bukan satu per project
    .get('/api/projects', ({ user }) => {
      if (!user) throw new HttpError(401, 'belum login')
      return { projects: databases.summaries(userProjects(user)) }
    })
    // Semua database di project user, untuk tampilan per engine
    .get('/api/databases', ({ user }) => {
      if (!user) throw new HttpError(401, 'belum login')
      return { databases: databases.inventory(userProjects(user).map(p => p.id)) }
    })
    .get('/api/projects/:pid', ({ params, user, ip }) => {
      const pid = projectId(params.pid)
      const role = requireRole(user, pid, 'developer', ip)
      const project = db.query(`SELECT id, path, name FROM projects WHERE id = ?`).get(pid)
      setPref(user!.id, pid, 'last_visited_at = $v', new Date().toISOString())
      const q = databases.quotaOf(pid)!
      const u = databases.usage(pid)
      return {
        project, role,
        quota: { maxDatabases: q.max_databases, maxSizeMb: q.max_size_mb, maxConnections: q.max_connections },
        usage: { databases: u.count, sizeBytes: u.size },
        databases: databases.list(pid),
      }
    })
    // Favorit milik user sendiri, cukup bisa melihat project
    .put('/api/projects/:pid/favorite', ({ params, body, user, ip }) => {
      const pid = projectId(params.pid)
      requireRole(user, pid, 'developer', ip)
      const favorite = (body as { favorite?: unknown } | null)?.favorite
      if (typeof favorite !== 'boolean') throw new HttpError(400, 'favorite harus true atau false')
      setPref(user!.id, pid, 'favorite = $v', favorite ? 1 : 0)
      return { favorite }
    })
    .post('/api/projects/:pid/databases', async ({ params, body, user, ip, set }) => {
      const pid = projectId(params.pid)
      requireRole(user, pid, 'developer', ip, 'database.create')
      const b = (body ?? {}) as { engine?: string; environment?: string; name?: string }
      const created = await databases.create(user, pid, { engine: b.engine ?? '', environment: b.environment ?? '', name: b.name ?? '' }, ip)
      set.status = 201
      return created
    })
    .get('/api/databases/:id', ({ params, user, ip }) => {
      const row = loadDatabase(params.id)
      const role = requireRole(user, row.project_id, 'developer', ip)
      const project = db.query(`SELECT id, path, name FROM projects WHERE id = ?`).get(row.project_id)
      return { ...databases.publicInfo(row), role, project }
    })
    .post('/api/databases/:id/password/reveal', ({ params, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'developer', ip, 'credential.reveal')
      return databases.revealPassword(user, row, ip)
    })
    .post('/api/databases/:id/password/rotate', ({ params, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'maintainer', ip, 'credential.rotate')
      return databases.rotatePassword(user, row, ip)
    })
    .delete('/api/databases/:id', async ({ params, body, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'maintainer', ip, 'database.delete')
      await databases.remove(user, row, String((body as any)?.confirm ?? ''), ip)
      return { ok: true }
    })
    // Adopsi dari web (opsi A): password root diketik admin per permintaan, hanya dipakai untuk pemeriksaan dan satu
    // GRANT, tidak disimpan dan tidak dicatat. check: true = hanya pemeriksaan.
    .post('/api/admin/adopt', async ({ body, user, ip }) => {
      requireAdmin(user)
      const b = (body ?? {}) as Record<string, unknown>
      const str = (k: string) => {
        const v = b[k]
        if (typeof v !== 'string' || !v) throw new HttpError(400, `${k} wajib diisi`)
        return v
      }
      const input: AdoptInput = {
        projectId: Number(b.projectId), environment: str('environment'), name: str('name'), database: str('database'),
        user: str('user'), password: str('password'), ciVariables: b.ciVariables === true,
      }
      if (!Number.isSafeInteger(input.projectId) || input.projectId <= 0) throw new HttpError(400, 'projectId tidak valid')
      const rootUrl = rootUrlFor(adoption, str('rootUser'), str('rootPassword'))
      try {
        if (b.check === true) {
          const { findings } = await checkAdoption(adoption, rootUrl, input)
          audit.log({ actor: user, action: 'database.adopt.check', projectId: input.projectId, result: 'ok', ip,
            detail: { database: input.database, blocked: findings.filter(f => f.level === 'block').length } })
          return { findings }
        }
        const r = await adoptDatabase(adoption, rootUrl, input, { acceptWarnings: b.acceptWarnings === true, actor: user, ip })
        if (!r.adopted) return { adopted: false, findings: r.findings }
        return {
          adopted: true, findings: r.findings, database: databases.publicInfo(databases.get(r.id)!),
          ciFailed: r.ci?.failed ?? null, backup: { status: r.backup.status, error: r.backup.error },
        }
      } catch (e: any) {
        if (e instanceof HttpError) throw e
        const msg = /password authentication failed/.test(e.message) ? 'login root gagal: user atau password root salah' : e.message
        audit.log({ actor: user, action: 'database.adopt', projectId: input.projectId, result: 'error', ip, detail: { database: input.database, error: msg } })
        throw new HttpError(400, `adopsi gagal: ${msg}`)
      }
    })
    .post('/api/databases/:id/rotation-lock', ({ params, body, user, ip }) => {
      const row = loadDatabase(params.id)
      requireAdmin(user)
      const locked = (body as { locked?: unknown } | null)?.locked
      if (typeof locked !== 'boolean') throw new HttpError(400, 'locked harus true atau false')
      return databases.setRotationLock(user, row, locked, ip)
    })
    .post('/api/databases/:id/detach', async ({ params, body, user, ip }) => {
      const row = loadDatabase(params.id)
      requireAdmin(user)
      await databases.detach(user, row, String((body as any)?.confirm ?? ''), ip)
      return { ok: true }
    })
    .get('/api/databases/:id/backups', ({ params, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'developer', ip)
      return backups.list(row.id)
    })
    .get('/api/databases/:id/ci-variables', ({ params, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'developer', ip)
      return ci.list(row.id)
    })
    .post('/api/databases/:id/ci-variables/sync', async ({ params, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'maintainer', ip, 'ci.sync')
      audit.log({ actor: user, action: 'ci.sync.request', target: `database:${row.id}`, projectId: row.project_id, result: 'ok', ip })
      return ci.sync(row)
    })

    // --- Object storage: file browser (Developer + Maintainer, key bucket sendiri) dan bucket publik (Maintainer)
    .get('/api/databases/:id/objects', async ({ params, query, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'developer', ip)
      return objects.list(row, query as Record<string, unknown>)
    })
    .get('/api/databases/:id/objects/download', ({ params, query, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'developer', ip)
      return objects.downloadUrl(row, query as Record<string, unknown>)
    })
    .post('/api/databases/:id/objects/upload', async ({ params, body, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'developer', ip, 'object.upload')
      return objects.uploadUrl(user, row, (body ?? {}) as Record<string, unknown>, ip)
    })
    .post('/api/databases/:id/objects/folder', async ({ params, body, user, ip, set }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'developer', ip, 'object.folder')
      const r = await objects.createFolder(user, row, (body ?? {}) as Record<string, unknown>, ip)
      set.status = 201
      return r
    })
    .post('/api/databases/:id/objects/delete', async ({ params, body, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'developer', ip, 'object.delete')
      return objects.remove(user, row, (body ?? {}) as Record<string, unknown>, ip)
    })
    .put('/api/databases/:id/public', async ({ params, body, user, ip }) => {
      const row = loadDatabase(params.id)
      requireRole(user, row.project_id, 'maintainer', ip, 'bucket.public')
      return objects.setPublic(user, row, (body as { public?: unknown } | null)?.public, ip)
    })

    // --- Aplikasi di platform deploy MCI: job ops GitLab dijalankan dengan token user sendiri (services/apps.ts)
    .get('/api/projects/:pid/apps', async ({ params, cookie, user, ip }) => {
      requireAppControl()
      const pid = projectId(params.pid)
      requireRole(user, pid, 'developer', ip)
      const token = await auth.gitlabToken(cookie[COOKIE]?.value as string | undefined)
      return { environments: await apps.overview(token, pid) }
    })
    .post('/api/projects/:pid/apps/:env/actions', async ({ params, body, cookie, user, ip, set }) => {
      requireAppControl()
      const pid = projectId(params.pid)
      requireRole(user, pid, 'developer', ip, 'app.action')
      const token = await auth.gitlabToken(cookie[COOKIE]?.value as string | undefined)
      const action = String((body as { action?: unknown } | null)?.action ?? '')
      const v = await apps.trigger(user!, token, pid, params.env, action, ip)
      set.status = 201
      return v
    })
    .get('/api/app-actions/:id', async ({ params, cookie, user, ip }) => {
      requireAppControl()
      const row = apps.get(params.id)
      if (!row) throw new HttpError(404, 'aksi tidak ditemukan')
      requireRole(user, row.project_id, 'developer', ip)
      const token = await auth.gitlabToken(cookie[COOKIE]?.value as string | undefined)
      return apps.view(token, row)
    })

    // --- Console (FR-16..19): semua anggota read-write, memakai user database project
    .post('/api/databases/:id/console', ({ params, body, user, ip }) => {
      const row = requireQueryable(loadDatabase(params.id))
      requireRole(user, row.project_id, 'developer', ip, 'console.query')
      return queryConsole.run(user, row, (body ?? {}) as any, ip)
    })
    // Penampil data (read-only, berhalaman): ?table=&schema=&page=&pageSize=&sort=&dir=
    .get('/api/databases/:id/rows', ({ params, query, user, ip }) => {
      const row = requireQueryable(loadDatabase(params.id))
      requireRole(user, row.project_id, 'developer', ip, 'data.view')
      return queryConsole.rows(user, row, query as Record<string, unknown>, ip)
    })
    .get('/api/databases/:id/schema', ({ params, user, ip }) => {
      const row = requireQueryable(loadDatabase(params.id))
      requireRole(user, row.project_id, 'developer', ip)
      return queryConsole.schema(row)
    })

    // --- Admin platform
    .get('/api/admin/projects', ({ user }) => {
      requireAdmin(user)
      return db.query(`SELECT p.id, p.path, p.name, q.max_databases, q.max_size_mb, q.max_connections,
          (SELECT COUNT(*) FROM databases d WHERE d.project_id = p.id AND d.status NOT IN ('deleted', 'failed')) AS databases,
          (SELECT COALESCE(SUM(size_bytes), 0) FROM databases d WHERE d.project_id = p.id AND d.status NOT IN ('deleted', 'failed')) AS size_bytes
        FROM projects p JOIN quotas q ON q.project_id = p.id ORDER BY p.path`).all()
    })
    .put('/api/admin/projects/:pid/quota', ({ params, body, user, ip }) => {
      const admin = requireAdmin(user)
      const b = (body ?? {}) as Record<string, unknown>
      return databases.setQuota(admin, projectId(params.pid),
        { maxDatabases: Number(b.maxDatabases), maxSizeMb: Number(b.maxSizeMb), maxConnections: Number(b.maxConnections) }, ip)
    })
    .get('/api/admin/audit', ({ query, user }) => {
      requireAdmin(user)
      return audit.list({
        projectId: query.project ? projectId(String(query.project)) : undefined,
        beforeId: query.before ? Number(query.before) : undefined,
        limit: query.limit ? Number(query.limit) : undefined,
      })
    })
    // Token bot kedaluwarsa = sinkron anggota dan CI/CD variable berhenti; admin diingatkan sebelum itu terjadi
    .get('/api/admin/bot-token', async ({ user }) => {
      requireAdmin(user)
      try {
        const t = await adoption.gitlab.botToken()
        const daysLeft = t.expiresAt ? Math.floor((Date.parse(`${t.expiresAt}T00:00:00Z`) - Date.now()) / 86_400_000) : null
        return { ok: true, ...t, daysLeft }
      } catch (e: any) {
        return { ok: false, error: e.message }
      }
    })
    .get('/api/admin/jobs', ({ user }) => {
      requireAdmin(user)
      return scheduler.status()
    })
    .post('/api/admin/jobs/:name/run', async ({ params, user, ip }) => {
      const admin = requireAdmin(user)
      try {
        const result = await scheduler.runNow(params.name)
        audit.log({ actor: admin, action: 'job.run', target: `job:${params.name}`, result: 'ok', ip })
        return { ok: true, result }
      } catch (e: any) {
        audit.log({ actor: admin, action: 'job.run', target: `job:${params.name}`, result: 'error', ip, detail: { error: e.message } })
        throw new HttpError(500, `job gagal: ${e.message}`)
      }
    })

    // --- Web UI (hasil `bun run build:web`); path lain jatuh ke index.html untuk routing sisi klien
    .get('/*', async ({ request, set }) => {
      const path = decodeURIComponent(new URL(request.url).pathname)
      if (path.startsWith('/api/') || path.startsWith('/auth/')) throw new HttpError(404, 'tidak ditemukan')
      const file = resolve(WEB_DIR, '.' + path)
      if (file.startsWith(WEB_DIR + sep) && !path.endsWith('/')) {
        const f = Bun.file(file)
        if (await f.exists()) {
          // Aset Vite punya hash di nama file, aman di-cache lama
          set.headers['cache-control'] = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
          return f
        }
      }
      const index = Bun.file(join(WEB_DIR, 'index.html'))
      if (!(await index.exists())) throw new HttpError(404, 'web UI belum dibangun (bun run build:web)')
      set.headers['cache-control'] = 'no-cache'
      set.headers['content-type'] = 'text/html; charset=utf-8'
      return index
    })
}
