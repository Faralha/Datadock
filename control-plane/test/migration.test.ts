// Migrasi 8 membangun ulang tabel databases (engine s3): data lama dan relasi credential/backup/CI variable tetap utuh
import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS, openDb } from '../src/db.ts'

test('database versi 7 dimigrasi tanpa kehilangan data, lalu menerima engine s3', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'datadock-mig-')), 'dd.sqlite')
  const old = new Database(path, { strict: true, create: true })
  old.exec('PRAGMA foreign_keys = ON')
  for (const [i, m] of MIGRATIONS.slice(0, 7).entries()) old.exec(`${m}; PRAGMA user_version = ${i + 1}`)
  old.exec(`
    INSERT INTO projects (id, path, name) VALUES (7, 'lab/x', 'x');
    INSERT INTO databases (id, project_id, engine, environment, name, physical_name, status, origin, ci_variables, rotation_locked)
      VALUES ('d1', 7, 'postgres', 'staging', 'app', 'p7_staging_app', 'ready', 'adopted', 0, 1);
    INSERT INTO credentials (database_id, db_user, password_enc) VALUES ('d1', 'p7_staging_app_u', 'v1.x.y.z');
    INSERT INTO backups (id, database_id, kind, path, status, expires_at) VALUES ('b1', 'd1', 'daily', '/backups/x', 'ok', '2099-01-01');
    INSERT INTO ci_variables (database_id, key, environment_scope, status) VALUES ('d1', 'APP_DB_HOST', 'staging', 'ok');
  `)
  old.close()

  const db = openDb(path)
  expect((db.query('PRAGMA user_version').get() as any).user_version).toBe(MIGRATIONS.length)
  expect((db.query('PRAGMA foreign_keys').get() as any).foreign_keys).toBe(1)
  expect(db.query(`SELECT * FROM databases WHERE id = 'd1'`).get()).toMatchObject({
    engine: 'postgres', physical_name: 'p7_staging_app', status: 'ready', origin: 'adopted', ci_variables: 0, rotation_locked: 1,
  })
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  db.exec(`INSERT INTO databases (id, project_id, engine, environment, name, physical_name, status)
    VALUES ('d2', 7, 's3', 'staging', 'files', 'p7-staging-files', 'ready')`)
  // Indeks unik dan foreign key tetap berlaku di tabel baru
  expect(() => db.exec(`INSERT INTO databases (id, project_id, engine, environment, name, physical_name, status)
    VALUES ('d3', 7, 's3', 'staging', 'files', 'p7-staging-files', 'ready')`)).toThrow()
  expect(() => db.exec(`INSERT INTO databases (id, project_id, engine, environment, name, physical_name, status)
    VALUES ('d4', 999, 's3', 'staging', 'x', 'p999-staging-x', 'ready')`)).toThrow()
  expect(() => db.exec(`INSERT INTO databases (id, project_id, engine, environment, name, physical_name, status)
    VALUES ('d5', 7, 'redis', 'staging', 'x', 'x', 'ready')`)).toThrow()
  db.close()
})
