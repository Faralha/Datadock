// Metadata platform di SQLite (bun:sqlite). Migrasi berurutan, dicatat di PRAGMA user_version.
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,               -- id user GitLab
    username TEXT NOT NULL,
    name TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_login_at TEXT
  );

  CREATE TABLE projects (
    id INTEGER PRIMARY KEY,               -- id project GitLab
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE memberships (
    user_id INTEGER NOT NULL REFERENCES users(id),
    project_id INTEGER NOT NULL REFERENCES projects(id),
    role TEXT NOT NULL CHECK (role IN ('developer', 'maintainer')),
    last_synced_at TEXT NOT NULL,
    PRIMARY KEY (user_id, project_id)
  );

  CREATE TABLE quotas (
    project_id INTEGER PRIMARY KEY REFERENCES projects(id),
    max_databases INTEGER NOT NULL,
    max_size_mb INTEGER NOT NULL,
    max_connections INTEGER NOT NULL
  );

  CREATE TABLE databases (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    engine TEXT NOT NULL CHECK (engine IN ('postgres', 'mariadb', 'mongo')),
    environment TEXT NOT NULL,
    name TEXT NOT NULL,
    physical_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('provisioning', 'ready', 'read_only', 'blocked', 'deleting', 'deleted', 'failed')),
    size_bytes INTEGER,
    size_checked_at TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    deleted_at TEXT
  );
  -- Satu nama logis per project/engine/environment selama DB masih ada
  CREATE UNIQUE INDEX databases_logical ON databases(project_id, engine, environment, name) WHERE status NOT IN ('deleted', 'failed');
  CREATE UNIQUE INDEX databases_physical ON databases(engine, physical_name) WHERE status NOT IN ('deleted', 'failed');

  CREATE TABLE credentials (
    database_id TEXT PRIMARY KEY REFERENCES databases(id),
    db_user TEXT NOT NULL,
    password_enc TEXT NOT NULL,
    rotated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE backups (
    id TEXT PRIMARY KEY,
    database_id TEXT NOT NULL REFERENCES databases(id),
    kind TEXT NOT NULL CHECK (kind IN ('daily', 'final', 'manual')),
    path TEXT NOT NULL,
    size_bytes INTEGER,
    status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'expired')),
    error TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX backups_database ON backups(database_id, started_at);

  -- Append-only (FR-28, NFR-12): UPDATE/DELETE ditolak oleh trigger
  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    actor_id INTEGER,
    actor_username TEXT,
    action TEXT NOT NULL,
    target TEXT,
    project_id INTEGER,
    result TEXT NOT NULL CHECK (result IN ('ok', 'error', 'denied')),
    ip TEXT,
    detail TEXT
  );
  CREATE INDEX audit_project ON audit_events(project_id, id);
  CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit_events append-only'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit_events append-only'); END;

  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  );

  CREATE TABLE oauth_states (
    state TEXT PRIMARY KEY,
    code_verifier TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE job_runs (
    name TEXT PRIMARY KEY,
    last_started_at TEXT,
    last_finished_at TEXT,
    last_status TEXT,
    last_error TEXT
  );
  `,
  `
  -- CI/CD variable yang dibuat platform di GitLab (FR-13..15)
  CREATE TABLE ci_variables (
    database_id TEXT NOT NULL REFERENCES databases(id),
    key TEXT NOT NULL,
    environment_scope TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'deleted')),
    last_error TEXT,
    synced_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (database_id, key)
  );
  `,
  `
  -- Preferensi project per user: favorit (di-pin di atas) dan kunjungan terakhir (sidebar "Terbaru")
  CREATE TABLE project_prefs (
    user_id INTEGER NOT NULL REFERENCES users(id),
    project_id INTEGER NOT NULL REFERENCES projects(id),
    favorite INTEGER NOT NULL DEFAULT 0,
    last_visited_at TEXT,
    PRIMARY KEY (user_id, project_id)
  );
  `,
  `
  -- Database yang sudah ada di instance lalu diambil alih (src/adopt.ts), bukan dibuat platform
  ALTER TABLE databases ADD COLUMN origin TEXT NOT NULL DEFAULT 'created' CHECK (origin IN ('created', 'adopted'));
  `,
  `
  -- Database adopsi dipakai pipeline yang sudah ada: CI/CD variable opsional, dan rotasi password dikunci sampai
  -- admin membukanya, supaya credential lama tidak berubah tanpa disengaja
  ALTER TABLE databases ADD COLUMN ci_variables INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE databases ADD COLUMN rotation_locked INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- Project tempat user berkontribusi menurut GitLab (push, merge request, issue setahun terakhir), diperbarui tiap
  -- login; dashboard menampilkannya lebih dulu
  CREATE TABLE user_contributions (
    user_id INTEGER NOT NULL REFERENCES users(id),
    project_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, project_id)
  );
  `,
  `
  -- Token OAuth GitLab milik user per sesi (terenkripsi), hanya bila APP_CONTROL aktif: tombol aplikasi menjalankan
  -- job GitLab atas nama user itu sendiri, bukan token bot. Dihapus bersama sesinya.
  ALTER TABLE sessions ADD COLUMN gitlab_token_enc TEXT;
  ALTER TABLE sessions ADD COLUMN gitlab_refresh_enc TEXT;
  ALTER TABLE sessions ADD COLUMN gitlab_token_expires_at TEXT;

  -- Aksi aplikasi (job ops MCI di GitLab) yang diminta dari DataDock. Isi log tidak disimpan; dibaca dari GitLab
  -- dengan token user yang melihat.
  CREATE TABLE app_actions (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    environment TEXT NOT NULL,
    action TEXT NOT NULL,
    job_id INTEGER NOT NULL,
    job_url TEXT NOT NULL,
    requested_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'success', 'failed', 'canceled')),
    finished_at TEXT
  );
  CREATE INDEX app_actions_env ON app_actions(project_id, environment, created_at);
  `,
  `
  -- Engine s3 (bucket Garage). CHECK tidak bisa diubah di SQLite, jadi tabel dibangun ulang (foreign key dimatikan
  -- selama migrasi, lihat openDb). Untuk s3: physical_name = nama bucket, credentials.db_user = access key id.
  CREATE TABLE databases_new (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    engine TEXT NOT NULL CHECK (engine IN ('postgres', 'mariadb', 'mongo', 's3')),
    environment TEXT NOT NULL,
    name TEXT NOT NULL,
    physical_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('provisioning', 'ready', 'read_only', 'blocked', 'deleting', 'deleted', 'failed')),
    size_bytes INTEGER,
    size_checked_at TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    deleted_at TEXT,
    origin TEXT NOT NULL DEFAULT 'created' CHECK (origin IN ('created', 'adopted')),
    ci_variables INTEGER NOT NULL DEFAULT 1,
    rotation_locked INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO databases_new SELECT id, project_id, engine, environment, name, physical_name, status, size_bytes, size_checked_at,
    created_by, created_at, deleted_at, origin, ci_variables, rotation_locked FROM databases;
  DROP TABLE databases;
  ALTER TABLE databases_new RENAME TO databases;
  CREATE UNIQUE INDEX databases_logical ON databases(project_id, engine, environment, name) WHERE status NOT IN ('deleted', 'failed');
  CREATE UNIQUE INDEX databases_physical ON databases(engine, physical_name) WHERE status NOT IN ('deleted', 'failed');
  `,
  `
  -- Bucket s3 publik: website access Garage menyala, isi bisa dibaca tanpa tanda tangan (PUBLIC_S3_WEB_URL)
  ALTER TABLE databases ADD COLUMN public INTEGER NOT NULL DEFAULT 0;
  `,
]

export function openDb(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { strict: true, create: true })
  // foreign_keys baru dinyalakan setelah migrasi: membangun ulang tabel induk (migrasi 8) butuh FK mati, dan PRAGMA ini
  // tidak berlaku di dalam transaksi. Keutuhan relasi diperiksa dengan foreign_key_check sebelum commit.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;')
  const { user_version } = db.query('PRAGMA user_version').get() as { user_version: number }
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v])
      const broken = db.query('PRAGMA foreign_key_check').all()
      if (broken.length) throw new Error(`migrasi ${v + 1} merusak foreign key: ${JSON.stringify(broken.slice(0, 3))}`)
      db.exec(`PRAGMA user_version = ${v + 1}`)
    })()
  }
  db.exec('PRAGMA foreign_keys = ON')
  return db
}

export { MIGRATIONS }

export type Db = Database

// Waktu dalam format datetime() SQLite (UTC, "YYYY-MM-DD HH:MM:SS") supaya bisa dibandingkan dengan datetime('now')
export const sqlTime = (d: Date) => d.toISOString().replace('T', ' ').slice(0, 19)
