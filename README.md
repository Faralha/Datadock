# DataDock

Platform **Database-as-a-Service** self-hosted yang terhubung dengan GitLab. Anggota project GitLab bisa membuat database PostgreSQL, MariaDB, atau MongoDB (dan bucket S3) sendiri dalam hitungan detik, tanpa menunggu admin.

> **Konteks.** DataDock awalnya dibangun untuk Lab MCI sebagai layanan internal bagi tim-tim project di lab yang men-deploy aplikasinya lewat GitLab CI. Repo ini adalah versi publiknya: hostname, alamat IP, dan catatan operasional internal sudah diganti dengan contoh (`*.example.com`, `db.internal`). Login memakai akun GitLab instance Anda sendiri.

## Fitur

- **Login GitLab.** Akses mengikuti role di project GitLab: Developer bisa membuat dan memakai database, Maintainer bisa juga menghapus dan merotasi password. Admin platform diatur lewat `ADMIN_USERNAMES` atau grup GitLab.
- **Database sekali klik** di instance PostgreSQL 18, MariaDB, dan MongoDB 8.0 yang sudah berjalan di server. Tiap database punya user sendiri dan terisolasi dari project lain.
- **Credential langsung ke pipeline.** Credential dipasang otomatis sebagai CI/CD variable project (`<NAMA>_DATABASE_URL`, `<NAMA>_DB_HOST`, `<NAMA>_DB_PASSWORD`, dll.) dengan scope environment GitLab. Diperbarui saat password dirotasi dan dihapus bersama database.
- **Console query, penjelajah skema, dan penampil data** di browser: isi tabel/koleksi bisa dilihat per halaman dan diurutkan per kolom tanpa menulis query. Console punya batas waktu, batas baris, dan konfirmasi untuk perintah destruktif.
- **Quota per project:** jumlah database, ukuran, dan koneksi. Database yang melewati quota otomatis jadi read-only atau diblokir, dan pulih sendiri setelah dikosongkan.
- **Backup harian** dengan `pg_dump`, `mariadb-dump`, dan `mongodump`, retensi 7 hari, plus backup akhir wajib sebelum database dihapus.
- **Audit log append-only** untuk semua aksi, termasuk akses yang ditolak.
- **Object storage S3 (opsional, `ENGINES=...,s3`):** bucket + access key per project per environment di [Garage](https://garagehq.deuxfleurs.fr/) (single node di server), dengan quota ukuran keras, rotasi key, backup harian (tar.gz), dan CI/CD variable `<NAMA>_S3_ENDPOINT`/`_ACCESS_KEY`/`_SECRET_KEY`/`_BUCKET`/`_PUBLIC_URL`. Tab **File** untuk melihat, mengunggah, mengunduh, dan menghapus file (key bucket sendiri, URL presigned), dan sakelar **bucket publik** (Maintainer) yang membuat isi bucket terbaca tanpa tanda tangan di `PUBLIC_S3_WEB_URL/<bucket>/<key>` plus variable `<NAMA>_S3_PUBLIC_BASE_URL`. Lihat [DEPLOYMENT.md](DEPLOYMENT.md#object-storage-s3-garage).
- **Engine bisa dipilih:** `ENGINES=postgres` bila MariaDB dan MongoDB belum dipakai.
- **Dashboard yang mengikuti kerjamu:** panduan tiga langkah untuk pengguna baru, project favorit, project tempatmu berkontribusi di GitLab (bagian **Kontribusimu**), lalu semua project per grup. Project yang memakai database paling banyak tampil lebih dulu. Halaman project punya tautan langsung ke GitLab dan ke pengaturan CI/CD variable.
- **Kontrol aplikasi (opsional, `APP_CONTROL`):** untuk aplikasi yang sudah di-deploy dengan platform deploy MCI, tombol Status, Log, Restart, Start, dan Stop per environment, dijalankan sebagai job GitLab atas nama user. Panel progres menjelaskan apa yang sedang ditunggu: antrean runner, aksi lain di repo yang sama, atau tahap restart/health check. Log live lewat Dozzle.
- **Adopsi database lama:** database PostgreSQL yang sudah ada di server (user, password, dan datanya) bisa diambil alih ke project oleh admin, lihat [DEPLOYMENT.md](DEPLOYMENT.md#mengadopsi-database-postgresql-yang-sudah-ada).

## Arsitektur

```
browser ── Cloudflare tunnel ── control plane (container) ── LAN db.internal ── PostgreSQL / MariaDB / MongoDB / Garage
                                  Bun + Elysia + SQLite                         (VM db, dikelola di luar pipeline)
                                  React web UI                    │
                                                                  └── GitLab (OAuth, anggota project, CI/CD variable)
```

- **Control plane:** satu container berisi API (Bun + Elysia), web UI (React + Vite + shadcn/ui), dan penjadwal job. Metadata di SQLite, password tenant dienkripsi AES-256-GCM.
- **Database:** pipeline tidak men-deploy engine. Control plane memakai akun `dbaas_admin` dengan hak minimum yang dibuat dari akun root sekali (bootstrap manual).
- **Pemilihan Bun + Elysia** berdasarkan spike, lihat [spike/REPORT.md](spike/REPORT.md).

## Struktur repo

| Path | Isi |
|---|---|
| [control-plane/](control-plane/) | API, web UI (`web/`), test, Dockerfile. Detail fitur dan keputusan desain di [control-plane/README.md](control-plane/README.md). |
| [.gitlab-ci.yml](.gitlab-ci.yml), [mci.yml](mci.yml) | Pipeline (component platform deploy MCI) dan cara aplikasi berjalan di platform |
| [deploy/](deploy/) | Contoh env file production, contoh root URL untuk bootstrap, instalasi Garage |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Cara deploy, CI/CD variable yang wajib, operasional, to-do infrastruktur |
| [compose.yml](compose.yml), [compose.dev.yml](compose.dev.yml) | Lingkungan pengembangan lokal |
| [spike/](spike/) | Spike Bun + Elysia dan laporannya |

## Menjalankan di lokal

Butuh Docker. Semua perintah dijalankan dari root repo.

```bash
cp .env.example .env
```

Isi semua password dan `ENCRYPTION_KEY` di `.env` (cara membuat kuncinya ada di file itu). Nyalakan engine, lalu buat akun admin hak minimum (cukup sekali):

```bash
docker compose up -d --wait postgres mariadb mongo
```

```bash
docker compose run --rm control-plane sh -c "bun install && bun run bootstrap"
```

Jalankan control plane dengan GitLab palsu, tanpa butuh instance GitLab:

```bash
docker compose -f compose.yml -f compose.dev.yml up -d
```

Buka http://localhost:3000, lalu pilih user di halaman login GitLab palsu: `dev` (Developer), `maintainer`, atau `ops` (admin platform).

## Test

Test berjalan terhadap engine asli (PostgreSQL, MariaDB, MongoDB dari `compose.yml`):

```bash
docker compose run --rm --no-deps control-plane bun run test
```

```bash
docker compose run --rm --no-deps control-plane bun run typecheck
```

Di CI, job `mci:test` menjalankan [control-plane/scripts/ci-test.sh](control-plane/scripts/ci-test.sh) dengan PostgreSQL, MariaDB, dan MongoDB sebagai service GitLab CI (versi sama dengan server).

Engine `s3` diuji terhadap Garage palsu (`test/fake-garage.ts`) di semua run. Uji driver terhadap Garage asli (`test/garage.test.ts`) hanya jalan bila `GARAGE_TEST_ADMIN_URL`, `GARAGE_TEST_ADMIN_TOKEN`, dan `GARAGE_TEST_S3_URL` diisi, mis. terhadap container `dxflrs/garage:v2.5.0` lokal atau lewat `deploy/garage/check.sh` di server.

## Deploy

DataDock di-deploy dengan platform deploy MCI (component `devops/ci-templates/app@1`). Setiap branch menjalankan secret scan, test, dan build; di `main`, deploy ke production (`mci:deploy:prod`) dijalankan **manual**, dan tombol `mci:ops:prod:*` tersedia.

Konfigurasi production ada di CI/CD variable `APP_ENV_FILE` (File, Protected, scope `prod`). Daftar isi, bootstrap akun admin, dan operasional ada di [DEPLOYMENT.md](DEPLOYMENT.md).

## Lisensi dan kredit

DataDock dirilis dengan [lisensi MIT](LICENSE), © 2026 Muhammad Zufar Al Hafidz. Dikembangkan untuk Lab MCI.

Dibangun di atas [Bun](https://bun.sh), [Elysia](https://elysiajs.com), [React](https://react.dev), [Vite](https://vite.dev), [TanStack Query](https://tanstack.com/query), [Tailwind CSS](https://tailwindcss.com), [shadcn/ui](https://ui.shadcn.com) dan [Radix UI](https://www.radix-ui.com), serta driver [postgres.js](https://github.com/porsager/postgres), [mysql2](https://github.com/sidorares/node-mysql2), dan [MongoDB Node.js Driver](https://github.com/mongodb/node-mongodb-native). Ikon dari [Lucide](https://lucide.dev) (ISC), font [Geist](https://vercel.com/font) (SIL OFL 1.1).

Logo PostgreSQL, MariaDB, MongoDB, Redis, dan GitLab diambil dari [Simple Icons](https://simpleicons.org) (CC0). Nama dan logo tersebut adalah merek dagang pemiliknya masing-masing dan dipakai hanya untuk menunjukkan engine atau layanan yang dipakai; DataDock tidak berafiliasi dengan maupun didukung oleh mereka.

## Status

Fase 1 (layanan inti) dan fase 2 (CI/CD variable, console, skema) sudah berjalan. Yang belum dikerjakan, antara lain monitoring, restore dari UI, dan pengajuan quota, tercatat di [control-plane/README.md](control-plane/README.md#belum-dikerjakan).
