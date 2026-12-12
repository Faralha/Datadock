import { test, expect } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { makeCipher, generatePassword } from '../src/crypto.ts'
import { openDb } from '../src/db.ts'
import { createAudit } from '../src/audit.ts'
import { createScheduler } from '../src/scheduler.ts'
import { physicalName, tenantUser } from '../src/services/databases.ts'
import { ident } from '../src/engines/types.ts'
import { roleFromAccess } from '../src/gitlab.ts'
import { cleanTrace, describeJob, engineOutput } from '../src/services/apps.ts'

test('AES-256-GCM: roundtrip, IV acak, dan ciphertext yang diubah ditolak', () => {
  const c = makeCipher(randomBytes(32).toString('base64'))
  const a = c.encrypt('rahasia'), b = c.encrypt('rahasia')
  expect(a).not.toBe(b)
  expect(c.decrypt(a)).toBe('rahasia')
  const parts = a.split('.')
  parts[3] = Buffer.from('lain').toString('base64url')
  expect(() => c.decrypt(parts.join('.'))).toThrow()
  expect(() => makeCipher(randomBytes(16).toString('base64'))).toThrow()
})

test('password acak: panjang tetap, hanya karakter aman', () => {
  const p = generatePassword()
  expect(p).toHaveLength(32)
  expect(p).toMatch(/^[A-Za-z0-9]+$/)
})

test('nama fisik mengikuti pola dan lolos validasi identifier', () => {
  const db = physicalName(142, 'staging', 'app')
  expect(db).toBe('p142_staging_app')
  expect(tenantUser(db)).toBe('p142_staging_app_u')
  expect(ident(tenantUser(physicalName(9999999999, 'abcdefghijkl', 'a'.repeat(24))))).toHaveLength(51)
  // Prefiks instance terpanjang (8 karakter) tetap di bawah batas identifier PostgreSQL (63)
  expect(ident(tenantUser(physicalName(9999999999, 'abcdefghijkl', 'a'.repeat(24), 'd1234567_')))).toHaveLength(60)
  expect(physicalName(142, 'dev', 'app', 'd9f3c1_')).toBe('d9f3c1_p142_dev_app')
  expect(() => ident('x; DROP DATABASE y')).toThrow()
  expect(() => ident('Upper')).toThrow()
})

test('pemetaan access level GitLab ke role platform', () => {
  expect(roleFromAccess(50)).toBe('maintainer')
  expect(roleFromAccess(40)).toBe('maintainer')
  expect(roleFromAccess(30)).toBe('developer')
  expect(roleFromAccess(20)).toBeNull()
  expect(roleFromAccess(10)).toBeNull()
})

test('audit log append-only: UPDATE dan DELETE ditolak', () => {
  const db = openDb(':memory:')
  const audit = createAudit(db)
  audit.log({ actor: { id: 1, username: 'a' }, action: 'x', result: 'ok' })
  expect(() => db.query(`UPDATE audit_events SET action = 'y'`).run()).toThrow(/append-only/)
  expect(() => db.query(`DELETE FROM audit_events`).run()).toThrow(/append-only/)
  expect(audit.list()).toHaveLength(1)
})

test('scheduler: job harian jalan sekali per hari, job interval sesuai jeda', async () => {
  const db = openDb(':memory:')
  let daily = 0, every = 0
  const hour = new Date().getUTCHours()
  const s = createScheduler(db, [
    { name: 'daily', dailyAtUtcHour: hour, run: async () => { daily++ } },
    { name: 'every', everyMinutes: 60, run: async () => { every++ } },
  ], 20)
  s.start()
  await Bun.sleep(150)
  s.stop()
  expect(daily).toBe(1)
  expect(every).toBe(1)
  await s.runNow('daily')
  expect(daily).toBe(2)
})

test('ENGINES: hanya engine aktif yang butuh konfigurasi, nilai tidak dikenal ditolak', async () => {
  const { loadConfig, engineConfig } = await import('../src/config.ts')
  const keys = ['ENGINES', 'ENCRYPTION_KEY', 'GITLAB_URL', 'GITLAB_CLIENT_ID', 'GITLAB_CLIENT_SECRET', 'GITLAB_BOT_TOKEN',
    'PG_ADMIN_URL', 'PG_ADMIN_PASSWORD', 'MARIADB_ADMIN_URL', 'MARIADB_ADMIN_PASSWORD', 'MONGO_ADMIN_URL', 'MONGO_ADMIN_PASSWORD']
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  try {
    for (const k of keys) delete process.env[k]
    Object.assign(process.env, { ENCRYPTION_KEY: 'x', GITLAB_URL: 'https://g', GITLAB_CLIENT_ID: 'i', GITLAB_CLIENT_SECRET: 's',
      GITLAB_BOT_TOKEN: 't', PG_ADMIN_PASSWORD: 'p@ss' })

    process.env.ENGINES = 'postgres'
    const cfg = loadConfig()
    expect(cfg.enabledEngines).toEqual(['postgres'])
    expect(Object.keys(cfg.engines)).toEqual(['postgres'])
    expect(engineConfig(cfg, 'postgres').adminUrl).toContain('dbaas_admin:p%40ss@')
    expect(() => engineConfig(cfg, 'mariadb')).toThrow('tidak aktif')

    process.env.ENGINES = 'mongo, postgres'
    process.env.MONGO_ADMIN_PASSWORD = 'm'
    expect(loadConfig().enabledEngines).toEqual(['postgres', 'mongo'])

    process.env.ENGINES = 'postgres,mysql'
    expect(() => loadConfig()).toThrow('ENGINES tidak valid: mysql')

    delete process.env.ENGINES
    expect(() => loadConfig()).toThrow('MARIADB_ADMIN_URL atau MARIADB_ADMIN_PASSWORD wajib diisi')
  } finally {
    for (const k of keys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])
  }
})

// --- Kontrol aplikasi: membaca status dan log job ops MCI dari GitLab

const TRACE_HEAD = '\x1b[0Ksection_start:1730000000:step_script\r\x1b[0K\x1b[0K\x1b[36;1mExecuting "step_script" stage of the job script\x1b[0;m\n'
  + '\x1b[32;1m$ set -e # collapsed multi-line command\x1b[0;m\n'
const job = (status: string, extra: Record<string, unknown> = {}) => ({
  id: 1, name: 'mci:ops:prod:restart', status, web_url: 'u', created_at: new Date(Date.now() - 90_000).toISOString(),
  started_at: null, finished_at: null, duration: null, queued_duration: null, ...extra,
})

test('job ops: antrean runner, menunggu lock, tahap engine', () => {
  expect(describeJob(job('pending', { queued_duration: 12.4 }), null, 'restart')).toMatchObject({ phase: 'queued', message: 'Antre menunggu runner deploy (12 detik)', detail: null })
  expect(describeJob(job('pending'), null, 'restart').detail).toContain('Runner deploy sedang sibuk')
  const waiting = TRACE_HEAD + '::mci-stage::verify\n::mci-stage::waiting-lock\n==> waiting for apply of be-main by della (job 7, since 2026-10-30T01:00:00Z) to finish in be-main\n'
  expect(describeJob(job('running'), waiting, 'restart')).toMatchObject({ phase: 'waiting', stage: 'waiting-lock',
    message: 'Menunggu aksi lain di repo ini selesai', detail: 'waiting for apply of be-main by della (job 7, since 2026-10-30T01:00:00Z) to finish in be-main' })
  const health = TRACE_HEAD + '::mci-stage::restarting\r\n==> restart x-blue\r\n::mci-stage::health\r\n==> waiting for x-blue to become healthy\r\n'
  expect(describeJob(job('running'), health, 'restart')).toMatchObject({ phase: 'running', stage: 'health', message: 'Menunggu aplikasi sehat (health check)' })
  // Engine lama tanpa penanda tahap
  expect(describeJob(job('running'), TRACE_HEAD + 'something\n', 'status').message).toBe('Runner menjalankan job')
})

test('job ops: keluaran status/log tanpa penanda dan tanpa baris GitLab; error engine saat gagal', () => {
  const ok = TRACE_HEAD + '::mci-stage::verify\n::mci-stage::waiting-lock\n==> waiting for apply\nagentic-bp/be in prod: version ab12\n  app  running\n\x1b[0Ksection_end:1730000001:step_script\r\x1b[0K\n'
    + '\x1b[32;1mCleaning up project directory and file based variables\x1b[0;m\n\x1b[32;1mJob succeeded\x1b[0;m\n'
  expect(engineOutput(cleanTrace(ok))).toBe('agentic-bp/be in prod: version ab12\n  app  running')
  expect(describeJob(job('success', { duration: 4.2 }), ok, 'status')).toMatchObject({ phase: 'success', done: true, message: 'Selesai dalam 4 detik' })
  expect(describeJob(job('success', { duration: 4.2 }), ok, 'restart').output).toBeNull()
  const failed = TRACE_HEAD + '::mci-stage::health\n==> waiting\nERROR: x-blue did not become healthy after restart: the container stopped (exit code 1)\n--- last log lines ---\nboom\n'
    + '\x1b[31;1mERROR: Job failed: exit status 1\x1b[0;m\n'
  const v = describeJob(job('failed', { duration: 30 }), failed, 'restart')
  expect(v).toMatchObject({ phase: 'failed', detail: 'x-blue did not become healthy after restart: the container stopped (exit code 1)' })
  expect(v.output).toEndWith('boom')
  expect(describeJob(job('canceled'), null, 'stop').phase).toBe('canceled')
})
