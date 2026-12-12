// Klien GitLab API v4 + OAuth2 (authorization code + PKCE)
import { createHash } from 'node:crypto'
import { randomToken } from './crypto.ts'

export const ACCESS = { guest: 10, reporter: 20, developer: 30, maintainer: 40, owner: 50 } as const
export type Role = 'developer' | 'maintainer'
export const roleFromAccess = (level: number): Role | null =>
  level >= ACCESS.maintainer ? 'maintainer' : level >= ACCESS.developer ? 'developer' : null

export type GitlabUser = { id: number; username: string; name: string; state?: string }
export type GitlabProject = { id: number; path_with_namespace: string; name: string }
export type GitlabMember = { id: number; username: string; access_level: number; state?: string }
// Token OAuth user: access token GitLab berlaku 2 jam, diperbarui dengan refresh token
export type OauthTokens = { accessToken: string; refreshToken: string | null; expiresAt: Date | null }
export type GitlabJob = {
  id: number; name: string; status: string; web_url: string; created_at: string
  started_at: string | null; finished_at: string | null; duration: number | null; queued_duration: number | null
  user?: { username: string } | null
}

export class GitlabError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

// scope: 'api' hanya bila kontrol aplikasi aktif (APP_CONTROL), karena menjalankan job butuh scope itu
export function createGitlab(opts: { url: string; clientId: string; clientSecret: string; botToken: string; redirectUri: string; scope?: string }) {
  async function api<T>(path: string, token: string): Promise<{ data: T; nextPage: string | null }> {
    const r = await fetch(`${opts.url}/api/v4${path}`, { headers: { authorization: `Bearer ${token}` } })
    if (!r.ok) throw new GitlabError(r.status, `GitLab ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`)
    return { data: (await r.json()) as T, nextPage: r.headers.get('x-next-page') || null }
  }

  async function paginate<T>(path: string, token: string) {
    const out: T[] = []
    const sep = path.includes('?') ? '&' : '?'
    for (let page: string | null = '1'; page; ) {
      const r: { data: T[]; nextPage: string | null } = await api<T[]>(`${path}${sep}per_page=100&page=${page}`, token)
      out.push(...r.data)
      page = r.nextPage
    }
    return out
  }

  async function oauthToken(params: Record<string, string>): Promise<OauthTokens> {
    const r = await fetch(`${opts.url}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: opts.clientId, client_secret: opts.clientSecret, ...params }),
    })
    if (!r.ok) throw new GitlabError(r.status, `token ${params.grant_type} gagal: ${r.status}`)
    const t = (await r.json()) as { access_token: string; refresh_token?: string; expires_in?: number }
    return {
      accessToken: t.access_token, refreshToken: t.refresh_token ?? null,
      expiresAt: t.expires_in ? new Date(Date.now() + t.expires_in * 1000) : null,
    }
  }

  async function send<T>(method: 'POST', path: string, token: string): Promise<T> {
    const r = await fetch(`${opts.url}/api/v4${path}`, { method, headers: { authorization: `Bearer ${token}` } })
    if (!r.ok) throw new GitlabError(r.status, `GitLab ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`)
    return (await r.json()) as T
  }

  return {
    // Mulai login: state + verifier PKCE disimpan pemanggil
    authorizeUrl() {
      const state = randomToken(24)
      const verifier = randomToken(48)
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const u = new URL(`${opts.url}/oauth/authorize`)
      u.search = new URLSearchParams({
        client_id: opts.clientId, redirect_uri: opts.redirectUri, response_type: 'code',
        scope: opts.scope ?? 'openid profile read_api', state, code_challenge: challenge, code_challenge_method: 'S256',
      }).toString()
      return { url: u.toString(), state, verifier }
    },

    async exchangeCode(code: string, verifier: string) {
      return oauthToken({ code, grant_type: 'authorization_code', redirect_uri: opts.redirectUri, code_verifier: verifier })
    },

    async refreshToken(refreshToken: string) {
      return oauthToken({ refresh_token: refreshToken, grant_type: 'refresh_token', redirect_uri: opts.redirectUri })
    },

    currentUser: async (token: string) => (await api<GitlabUser>('/user', token)).data,

    // Dua kueri dengan min_access_level menghitung akses warisan grup dengan benar (dihitung GitLab sendiri)
    async userProjects(token: string) {
      const [dev, maint] = await Promise.all([
        paginate<GitlabProject>(`/projects?membership=true&min_access_level=${ACCESS.developer}&simple=true`, token),
        paginate<GitlabProject>(`/projects?membership=true&min_access_level=${ACCESS.maintainer}&simple=true`, token),
      ])
      const maintIds = new Set(maint.map(p => p.id))
      return dev.map(p => ({ project: p, role: (maintIds.has(p.id) ? 'maintainer' : 'developer') as Role }))
    },

    // Project yang dikontribusikan user setahun terakhir (dihitung GitLab dari event push, MR, issue, dll.)
    async contributedProjects(token: string, userId: number) {
      return (await paginate<GitlabProject>(`/users/${userId}/contributed_projects?simple=true`, token)).map(p => p.id)
    },

    async isGroupMember(token: string, group: string, userId: number) {
      try {
        const { data } = await api<GitlabMember>(`/groups/${encodeURIComponent(group)}/members/all/${userId}`, token)
        return data.state !== 'blocked'
      } catch (e) {
        if (e instanceof GitlabError && e.status === 404) return false
        throw e
      }
    },

    // Sinkron berkala dengan token bot (FR-04, FR-05)
    async projectMembers(projectId: number) {
      return paginate<GitlabMember>(`/projects/${projectId}/members/all`, opts.botToken)
    },

    // CI/CD variable dengan token bot (FR-13..15). Kunci + environment_scope menentukan satu variable.
    // Semua variable project (kunci + scope), untuk mencegah adopsi menimpa variable yang sudah dipakai pipeline
    async listVariables(projectId: number) {
      return (await paginate<{ key: string; environment_scope: string }>(`/projects/${projectId}/variables`, opts.botToken))
        .map(v => ({ key: v.key, environment_scope: v.environment_scope }))
    },

    async upsertVariable(projectId: number, v: { key: string; value: string; masked: boolean; environment_scope: string }) {
      const body = JSON.stringify({ ...v, raw: true, protected: false, variable_type: 'env_var' })
      const headers = { authorization: `Bearer ${opts.botToken}`, 'content-type': 'application/json' }
      const created = await fetch(`${opts.url}/api/v4/projects/${projectId}/variables`, { method: 'POST', headers, body })
      if (created.ok) return
      const text = await created.text()
      if (created.status !== 400 || !/already been taken/.test(text))
        throw new GitlabError(created.status, `buat variable ${v.key}: ${created.status} ${text.slice(0, 200)}`)
      const scope = encodeURIComponent(v.environment_scope)
      const updated = await fetch(`${opts.url}/api/v4/projects/${projectId}/variables/${v.key}?filter[environment_scope]=${scope}`,
        { method: 'PUT', headers, body })
      if (!updated.ok) throw new GitlabError(updated.status, `ubah variable ${v.key}: ${updated.status} ${(await updated.text()).slice(0, 200)}`)
    },

    async deleteVariable(projectId: number, key: string, environmentScope: string) {
      const scope = encodeURIComponent(environmentScope)
      const r = await fetch(`${opts.url}/api/v4/projects/${projectId}/variables/${key}?filter[environment_scope]=${scope}`,
        { method: 'DELETE', headers: { authorization: `Bearer ${opts.botToken}` } })
      if (!r.ok && r.status !== 404) throw new GitlabError(r.status, `hapus variable ${key}: ${r.status}`)
    },

    // Masa berlaku token bot sendiri. Personal access token GitLab paling lama berlaku setahun.
    async botToken() {
      const { data } = await api<{ name: string; scopes: string[]; expires_at: string | null; active: boolean }>('/personal_access_tokens/self', opts.botToken)
      return { name: data.name, scopes: data.scopes, expiresAt: data.expires_at, active: data.active }
    },

    // Job ops MCI dengan token user sendiri: GitLab yang memutuskan siapa boleh menjalankan job di branch terlindung
    async pipelines(token: string, projectId: number, ref: string, perPage: number) {
      return (await api<{ id: number; sha: string; status: string; created_at: string }[]>(
        `/projects/${projectId}/pipelines?ref=${encodeURIComponent(ref)}&per_page=${perPage}`, token)).data
    },
    async pipelineJobs(token: string, projectId: number, pipelineId: number) {
      return paginate<GitlabJob>(`/projects/${projectId}/pipelines/${pipelineId}/jobs`, token)
    },
    job: async (token: string, projectId: number, jobId: number) => (await api<GitlabJob>(`/projects/${projectId}/jobs/${jobId}`, token)).data,
    playJob: (token: string, projectId: number, jobId: number) => send<GitlabJob>('POST', `/projects/${projectId}/jobs/${jobId}/play`, token),
    retryJob: (token: string, projectId: number, jobId: number) => send<GitlabJob>('POST', `/projects/${projectId}/jobs/${jobId}/retry`, token),
    async jobTrace(token: string, projectId: number, jobId: number) {
      const r = await fetch(`${opts.url}/api/v4/projects/${projectId}/jobs/${jobId}/trace`, { headers: { authorization: `Bearer ${token}` } })
      if (!r.ok) throw new GitlabError(r.status, `GitLab trace job ${jobId}: ${r.status}`)
      return r.text()
    },

    async project(projectId: number) {
      try {
        return (await api<GitlabProject>(`/projects/${projectId}`, opts.botToken)).data
      } catch (e) {
        if (e instanceof GitlabError && e.status === 404) return null
        throw e
      }
    },
  }
}
export type Gitlab = ReturnType<typeof createGitlab>
