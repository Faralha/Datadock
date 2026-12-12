# Deployment DataDock

DataDock di-deploy dengan **platform deploy MCI**: component `devops/ci-templates/app@1` di [.gitlab-ci.yml](.gitlab-ci.yml) dan engine `mci-deploy` (≥ 0.4.0) di server. Cara aplikasi berjalan ditulis di [mci.yml](mci.yml). 

| Branch | Job | URL |
|---|---|---|
| semua | `mci:secret-scan`, `mci:test` (typecheck + test terhadap engine asli), `mci:build` (image tidak di-push) | – |
| `main` | yang di atas + push image ke registry GitLab repo ini + **`mci:deploy:prod` (manual)** + tombol `mci:ops:prod:*` | `https://db.example.com` |

Tidak ada environment staging: `mci.yml` dan quota platform cukup untuk satu instance. Branch `staging` tidak dipakai.

## Model: instance database yang sudah ada di server

PostgreSQL, MariaDB, MongoDB, dan Garage **dikelola di luar pipeline**. Pipeline hanya men-deploy **control plane**. Engine tidak pernah di-deploy, di-restart, atau di-upgrade oleh pipeline.

Contoh topologi dua VM:

```
 VM apps (apps.internal)                           VM db (db.internal)
 ┌───────────────────────────────────────┐        ┌────────────────────────────────────────┐
 │ prod-<group>-datadock-<blue|green>    │  LAN   │ PostgreSQL 18      :5432               │
 │   /data    → volume ...-app-data      │ ─────► │ MariaDB 11.8       :3306               │
 │   /backups → volume ...-app-backups   │        │ MongoDB 8.0        :27017              │
 │ gateway + cloudflared                 │        │ Garage v2.5.0      :3020/:3023         │
 └──────────────────┬────────────────────┘        │ public-proxy :3024 + cloudflared-files │
                    │                             └───────────────────┬────────────────────┘
          https://db.example.com                         https://files.example.com
                                   aplikasi tenant → PUBLIC_*_HOST:port (db.internal)
```

Pada instalasi satu server, semua engine dijangkau lewat `host.docker.internal`.

## Yang khusus untuk DataDock di platform

1. **Engine dijangkau lewat alamat VM db** (mis. `PG_HOST=db.internal`, `S3_ENDPOINT=http://db.internal:3020`, `S3_ADMIN_URL=http://db.internal:3023`). Batasi `pg_hba.conf` ke subnet internal (scram-sha-256). Pada instalasi satu server, pakai `host.docker.internal` dan subnet Docker (`172.16.0.0/12`).
2. **DNS publik untuk GitLab.** Bila DNS internal me-resolve hostname GitLab ke `127.0.0.1` (yang di dalam container berarti container itu sendiri), `mci.yml` memakai `dns: [1.1.1.1, 1.0.0.1]` (fitur `mci-deploy` ≥ 0.4.0, dibatasi `allowed_dns` di `/etc/mci/policy.yml`), jadi GitLab dihubungi lewat DNS publik seperti browser. Nama container platform tetap ter-resolve oleh DNS bawaan Docker.
3. **Data di named volume.** `/data` (metadata SQLite: user, project, credential terenkripsi) dan `/backups` (file backup) adalah volume platform `prod-<group>-datadock-app-data` dan `prod-<group>-datadock-app-backups`. Backup VM/volume ini secara berkala.

4. **Bootstrap akun admin manual.** Akun `dbaas_admin` hak minimum dibuat atau diselaraskan dengan akun root sekali per engine (lihat [Bootstrap akun admin](#bootstrap-akun-admin)). Akun root tidak pernah masuk CI/CD variable maupun container yang berjalan.
5. **Test terhadap engine asli.** `mci:test` memakai image `oven/bun:1.3.14-slim`, memasang `pg_dump` 18, `mariadb-dump` 12.2, dan `mongodump` dengan [control-plane/scripts/install-db-tools.sh](control-plane/scripts/install-db-tools.sh) (script yang sama dipakai Dockerfile), lalu menjalankan typecheck dan semua test terhadap PostgreSQL 18.3, MariaDB 12.2.2, dan MongoDB 8.0 sebagai service GitLab CI. Hasil JUnit tampil di merge request.
6. **Health check.** Versi baru baru menerima trafik setelah `/health` menjawab 200, yaitu saat semua engine di `ENGINES` terjangkau. Bila satu engine mati, deploy baru gagal dan versi lama tetap melayani.
7. **Yang hilang dibanding template lama:** SAST (Semgrep, Trivy FS), DAST (ZAP), dan SonarQube; component platform hanya menjalankan secret scan (TruffleHog).

## Prasyarat

### Di server (sekali, oleh DevOps)

- `mci-deploy` ≥ 0.4.0 terpasang (`mci-deploy --version`).
- Group `devops` terdaftar di `/etc/mci/projects.yml`:
  ```yaml
    devops:
      namespaces: [devops]
      quota_memory: 2g
  ```
- Container Registry repo DataDock aktif (Settings → General → Visibility).

### CI/CD variable di GitLab

Di **Settings → CI/CD → Variables** project DataDock:

| Variable | Tipe | Scope | Isi |
|---|---|---|---|
| `APP_ENV_FILE` | **File**, Protected | `prod` | konfigurasi control plane, lihat [deploy/app.env.example](deploy/app.env.example) |

**Isi minimum `APP_ENV_FILE`** (control plane gagal start tanpa ini):

- `ENCRYPTION_KEY`: 32 byte base64 (`openssl rand -base64 32`). Buat sekali dan **jangan pernah diganti**.
- `GITLAB_URL`, `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET`: OAuth application di GitLab lab.
- `GITLAB_BOT_TOKEN`: personal access token akun bot (admin GitLab), scope `api`. **Berlaku paling lama setahun**, lihat [Token bot GitLab](#token-bot-gitlab).
- `ENGINES`: engine yang dipakai, mis. `postgres,mariadb,s3` (default `postgres,mariadb,mongo`; `s3` harus disebut).
- `PG_ADMIN_PASSWORD`, `MARIADB_ADMIN_PASSWORD`, `MONGO_ADMIN_PASSWORD`: password `dbaas_admin`, hanya untuk engine database di `ENGINES`.
- `S3_ADMIN_TOKEN` dan kawan-kawan bila `s3` dipakai, lihat [Object storage](#object-storage-s3-garage).
- `PG_HOST`/`PG_PORT`, dst.: default `host.docker.internal` dan port standar.
- `PUBLIC_*_HOST`: alamat server yang dipakai aplikasi tenant.
- `ADMIN_USERNAMES` dan/atau `ADMIN_GROUP`: admin platform (FR-02).
- Opsional: `APP_CONTROL=true` dan `DOZZLE_URL`, lihat [Kontrol aplikasi](#kontrol-aplikasi-platform-deploy-mci).

`PUBLIC_URL`, `TRUST_PROXY`, `COOKIE_SECURE`, `SQLITE_PATH`, dan `BACKUP_DIR` diatur `mci.yml`, jangan diisi.

### GitLab OAuth application

- Redirect URI: `https://db.example.com/auth/callback`
- Scope: `openid`, `profile`, `read_api`. Bila `APP_CONTROL=true`, centang juga **`api`** (Admin → Applications → DataDock → Edit), karena login lalu meminta scope itu; tanpa centang itu login gagal `invalid_scope`.

### Instance database

- **Instance database** harus menerima koneksi dari container Docker, bukan hanya dari localhost:
  - PostgreSQL: `listen_addresses` dan `pg_hba.conf` untuk subnet Docker (`172.16.0.0/12`).
  - MariaDB: `bind-address`.
  - MongoDB: `net.bindIp` (default `127.0.0.1` tidak terjangkau dari container).
- **Aplikasi tenant** harus bisa menjangkau port instance di `PUBLIC_*_HOST`. Jangan pakai `db.example.com`: nama itu milik web UI dan lewat Cloudflare tunnel, yang hanya meneruskan HTTP.

## Bootstrap akun admin

Sekali per engine database (dan setiap kali password `dbaas_admin` di `APP_ENV_FILE` diganti), dengan akun root yang hanya ada di file sementara di server:

```bash
sudo install -m 600 /dev/null /root/datadock-root.env && sudoedit /root/datadock-root.env   # isi seperti deploy/root.env.example
c=$(docker ps --filter label=mci.repo=datadock --filter label=mci.env=prod --filter label=mci.service=app -q | head -1)
sudo sh -c "docker inspect $c -f '{{range .Config.Env}}{{println .}}{{end}}' > /root/datadock-app.env"
sudo docker run --rm --add-host host.docker.internal:host-gateway --env-file /root/datadock-app.env \
  --env-file /root/datadock-root.env --entrypoint bun "$(docker inspect $c -f '{{.Config.Image}}')" src/bootstrap.ts
sudo rm -f /root/datadock-root.env /root/datadock-app.env
```

Bootstrap idempoten: aman diulang.

## Operasional

- **Status, log, restart, start, stop:** tombol `mci:ops:prod:*` di pipeline terbaru `main` (atau dari DataDock sendiri bila `APP_CONTROL=true`).
- **Rollback:** jalankan `mci:ops:prod` dengan `MCI_OP=rollback MCI_SHA=<8 karakter commit>` (10 rilis terakhir disimpan). Migrasi SQLite tidak dibatalkan otomatis: sebelum deploy yang memuat migrasi baru, salin `/data/datadock.sqlite` (lihat backup metadata di bawah).
- **Backup metadata SQLite:** `docker run --rm -v prod-devops-datadock-app-data:/data:ro -v /data/db_backups/datadock:/out alpine:3.22 cp /data/datadock.sqlite /out/datadock-$(date +%F).sqlite` (jalankan dengan sudo; WAL ikut aman karena SQLite memakai `journal_mode=WAL` dan file `-wal` ikut disalin bila ada).
- **Upgrade versi engine di server** dilakukan tim DevOps di luar pipeline. Setelah itu, sesuaikan versi tool klien di [control-plane/Dockerfile](control-plane/Dockerfile) (`PG_MAJOR`, `MARIADB_SERIES`) dan image service di [.gitlab-ci.yml](.gitlab-ci.yml), lalu deploy ulang. `pg_dump` harus berversi major yang sama atau lebih baru dari server.
- **`ENCRYPTION_KEY` tidak boleh hilang atau diganti.** Tanpa kunci itu, semua password database yang tersimpan tidak bisa dibaca.

## Kontrol aplikasi (platform deploy MCI)

Dengan `APP_CONTROL=true`, halaman project punya bagian **Aplikasi**: tombol Status, Log, Restart, Start, dan Stop untuk environment `staging` dan `prod` aplikasi yang di-deploy dengan platform deploy MCI (`mci-deploy` + component `devops/ci-templates/app`).

- **Cara kerja.** Tiap tombol menjalankan job ops dari component (`mci:ops:<env>:<aksi>`) di pipeline terakhir branch `staging`/`main` yang memiliki job itu: job manual di-*play*, job yang sudah selesai di-*retry*. Tidak ada pipeline baru, jadi status pipeline branch tidak berubah.
- **Hanya project yang sudah pindah.** Project yang pipeline-nya belum memakai component tidak punya job `mci:ops:*`, jadi tidak mendapat tombol; halaman project menampilkan keterangan saja. DataDock memeriksa 5 pipeline terakhir tiap branch. Start dan Stop butuh component ≥ 1.2.0.
- **Atas nama user, bukan bot.** Login meminta scope `api`, dan token OAuth user disimpan terenkripsi (AES-256-GCM) di sesinya, diperbarui otomatis tiap 2 jam, dan hilang bersama sesi. GitLab sendiri yang memutuskan izin: job prod ada di pipeline `main`, jadi hanya yang boleh merge ke `main` yang bisa menjalankannya. Token bot tidak pernah dipakai untuk ini. User yang login sebelum `APP_CONTROL` aktif diminta login ulang.
- **Status yang ditampilkan.** DataDock membaca job dan log-nya dari GitLab tiap 2 detik: *antre* (menunggu runner `mci-deploy`, dengan lama antre), *menunggu aksi lain di repo ini* (lock engine: deploy atau aksi lain di repo yang sama), lalu tahap engine (`::mci-stage::` dari `mci-deploy` ≥ 0.3.0: restart, health check, dst.), dan hasil akhir. Restart dan Start baru dianggap selesai setelah aplikasi lolos health check. Keluaran Status dan Log ditampilkan; isi log tidak disimpan DataDock.
- **Satu aksi per environment.** Klik saat aksi lain masih berjalan tidak membuat job baru; panel mengikuti aksi yang sedang berjalan.
- **Log live** memakai Dozzle (`DOZZLE_URL`), bukan DataDock. Dozzle membaca `docker.sock` dan melihat semua container: pasang login dan filter per project (label `mci.project`) sebelum tautannya dibuka untuk developer.
- Semua klik tercatat di audit log (`app.action`), termasuk yang ditolak GitLab.

## Token bot GitLab

`GITLAB_BOT_TOKEN` adalah personal access token milik akun bot `datadock-bot` (admin GitLab, supaya bisa membaca anggota dan menulis CI/CD variable di semua grup). Token ini dipakai untuk:

- **sinkron anggota project** tiap 15 menit: akses yang dicabut di GitLab ikut hilang di DataDock;
- **CI/CD variable**: membuat, memperbarui saat rotasi password, dan menghapus `<NAMA>_DATABASE_URL` dan kawan-kawannya;
- **adopsi**: memeriksa variable yang sudah ada di project.

Login user tidak memakai token ini (memakai OAuth), jadi user tetap bisa masuk walau token bot kedaluwarsa.

### Masa berlaku: paling lama 1 tahun

GitLab mewajibkan tanggal kedaluwarsa pada personal access token, paling lama **365 hari** sejak dibuat (bisa lebih pendek bila admin instance mengaturnya). Setelah lewat:

- job `sync-memberships` dan `retry-ci-variables` gagal dengan `401 Unauthorized` (terlihat di Admin → **Job terjadwal**);
- database baru tetap jadi, tapi CI/CD variable-nya tidak terpasang (status variable `error`);
- rotasi password tetap mengganti password di engine, tapi variable di GitLab tidak ikut diperbarui, sehingga pipeline memakai password lama.

DataDock mengingatkan admin lebih dulu: Admin → **Job terjadwal** menampilkan tanggal kedaluwarsa token, dan mulai **30 hari** sebelum kedaluwarsa muncul banner peringatan di setiap halaman untuk admin.

### Memperbarui token

Lakukan sebelum tanggal kedaluwarsa, catat tanggal berikutnya di kalender tim.

1. Masuk GitLab sebagai `datadock-bot` (atau impersonate dari Admin Area → Users).
2. **Edit profile → Access tokens → Add new token.** Nama `datadock`, scope **`api`**, tanggal kedaluwarsa setahun ke depan (maksimum).
3. Salin token. Buka project DataDock → **Settings → CI/CD → Variables** → `APP_ENV_FILE`, ganti nilai `GITLAB_BOT_TOKEN`, simpan.
4. Jalankan ulang job **`mci:deploy:prod`** dari pipeline terbaru di `main`. Deploy hanya memperbarui env dan mengganti container; data di volume tidak tersentuh.
5. Di Admin → **Job terjadwal**, pastikan tanggal kedaluwarsa sudah berganti, lalu tekan **Jalankan** pada `sync-memberships` dan `retry-ci-variables` untuk mengejar sinkron yang tertunda.
6. Cabut (revoke) token lama di halaman Access tokens.

Bila token sudah terlanjur kedaluwarsa, langkahnya sama. Langkah 5 memasang ulang CI/CD variable yang gagal selama token mati.

## Mengadopsi database PostgreSQL yang sudah ada

Database lama di instance yang sama (beserta user, password, dan datanya) bisa diambil alih ke sebuah project tanpa memindahkan data. Setelah diadopsi, database itu mendapat backup harian, quota, console, dan penjelajah skema seperti database buatan DataDock.

**Adopsi tidak mengubah credential:** nama database, user, dan password tetap sama, jadi pipeline yang sudah ada tidak terganggu. Rotasi password **dikunci** sampai admin membukanya, dan CI/CD variable DataDock **tidak dibuat** kecuali dipilih.

**Sebelum mulai:**
- Project harus sudah dikenal DataDock: salah satu anggotanya pernah login.
- Quota project harus muat: jumlah database dan ukurannya. Naikkan dulu di Admin → Quota bila perlu, kalau tidak database langsung jadi read-only.
- Nama database dan user harus huruf kecil, angka, atau `_`.

**Dari web (cara utama):** Admin → **Adopsi database**. Isi database lama (nama, user, password), project tujuan, environment, nama, dan akun root PostgreSQL. Tekan **Periksa**, baca hasilnya, lalu **Adopsi database**. Password root hanya dipakai untuk permintaan itu: tidak disimpan dan tidak dicatat di audit log.

**Atau lewat command di server**, dengan akun root yang hanya diberikan untuk run ini:

```bash
docker exec -it -e PG_ROOT_URL='postgres://postgres:<pw>@host.docker.internal:5432/postgres' prod-devops-datadock-<blue|green> \
  bun src/adopt.ts --project <id project GitLab> --env prod --name app --database <db lama> --user <user lama>
```

Password user lama diminta tanpa ditampilkan. `--env` dan `--name` menentukan scope dan prefiks CI/CD variable (`APP_DATABASE_URL`, dst.). Tambahkan `--ci-variables` untuk membuat CI/CD variable DataDock.

**Yang diperiksa dulu (tidak ada yang diubah sampai semua lolos):**

| Hasil | Pemeriksaan |
|---|---|
| ditolak | database atau user tidak ada; password salah; user SUPERUSER/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS atau NOLOGIN; database bukan milik user itu; ada tabel/view/sequence milik role lain (backup akan gagal); quota tidak muat; nama sudah dipakai atau database sudah dikelola; bila CI/CD variable dipilih: variable dengan nama yang sama sudah ada di project (scope sama atau `*`) |
| peringatan, butuh `--yes` | user anggota role lain atau pemilik database lain (`dbaas_admin` ikut mewarisi haknya); semua user boleh CONNECT ke database itu (hak `PUBLIC`, dibiarkan apa adanya) |

**Bila lolos:**
1. Root menjalankan `GRANT <user lama> TO dbaas_admin WITH ADMIN OPTION, INHERIT TRUE, SET TRUE`. Ini memberi `dbaas_admin` kendali atas user itu saja: rotasi password, batas koneksi, quota, dan membaca datanya untuk backup.
2. Database didaftarkan ke project sebagai **Diadopsi** dengan rotasi terkunci, password disimpan terenkripsi, dan CI/CD variable dibuat bila dipilih.
3. Backup pertama langsung dijalankan untuk membuktikan backup bisa membaca semua data.

**Setelah diadopsi:**
- Database adopsi **tidak bisa dihapus** lewat DataDock. Admin bisa **Lepas database** (tab Pengaturan): DataDock berhenti mengelolanya dan CI/CD variable dihapus, tetapi database, user, dan datanya tetap ada.
- Rotasi password dikunci. Admin bisa **Buka kunci** di tab Pengaturan setelah aplikasi lama tidak lagi menyimpan password sendiri; rotasi memutus aplikasi yang masih memakai password lama.
- Quota tetap berlaku: bila database tumbuh melewati quota project, database jadi read-only (PostgreSQL: diblokir di atas 120%). Beri project quota yang lega.
- Untuk mencabut hak `dbaas_admin` setelah dilepas: `docker exec -it -e PG_ROOT_URL=... prod-devops-datadock-<blue|green> bun src/adopt.ts --revoke --user <user lama>`.

## Object storage S3 (Garage)




Engine `s3` memberi tiap project satu **bucket + access key per environment**, seperti database: dibuat dari UI (pilih engine *Object storage*), quota ukuran keras, rotasi key, backup harian, audit, dan CI/CD variable otomatis. Backend-nya [Garage](https://garagehq.deuxfleurs.fr/) v2.5.0 single node, bare-metal di server. Garage berlisensi AGPL-3.0 dan dijalankan tanpa modifikasi.

```
 aplikasi tenant ──S3 (SigV4)──► db.internal:3020   ───────────────────────────────────────┐
 browser ──https://files.example.com──► cloudflared ──► proxy 127.0.0.1:3024 ─┬─ bertanda tangan ──► :3020 ─┤ garage
          (URL presigned, bucket publik)            (garage-public-proxy) └─ GET anonim ──► :3022 ─┤ (systemd, user garage)
 DataDock ─────host.docker.internal:3023 (admin API, bearer token)─────────────────────────────┤ /var/lib/garage/{meta,data}
                                                                          RPC 127.0.0.1:3021 ─┘
```

| Port | Bind | Untuk |
|---|---|---|
| 3020 | `0.0.0.0` | S3 API: aplikasi tenant, DataDock (backup, kosongkan bucket, file browser), proxy publik |
| 3021 | `127.0.0.1` | RPC Garage (satu node, tidak perlu keluar) |
| 3022 | `127.0.0.1` | Endpoint website Garage (`[s3_web]`, `root_domain = ".web.garage"`): isi bucket publik, read-only, hanya lewat proxy |
| 3023 | `0.0.0.0` atau IP docker0 `172.17.0.1` | Admin API untuk DataDock (`S3_ADMIN_URL`); dilindungi admin token. Batasi ke jaringan internal |
| 3024 | `127.0.0.1` | Proxy publik (nginx di container, `garage-public-proxy.service`), tujuan tunnel `files.example.com` |
| – | – | K2V Garage tidak diaktifkan |

**Model per resource.** Nama `files` di environment `staging` project 42 → bucket `p42-staging-files` dan access key bernama sama (garis bawah di nama jadi tanda hubung; nama tidak boleh diakhiri `_`). Key tenant hanya punya izin read+write di bucket-nya sendiri, tidak bisa membuat bucket. Key platform `datadock-platform` (dibuat otomatis oleh DataDock) mendapat read+write di setiap bucket untuk backup dan untuk mengosongkan bucket saat dihapus.

**Quota.** Batas keras bucket di Garage = quota ukuran project (`max_size_mb`); upload yang melewatinya langsung ditolak (`403 ... Bucket size quota is reached`), termasuk multipart. Total semua database + bucket project tetap dicek job `enforce-quotas` tiap 5 menit: bila lewat, key tenant dibuat read-only (`DenyBucketKey` write). Bucket ikut dihitung di jumlah database project. Mengubah quota di Admin → Quota langsung memperbarui batas semua bucket project (`quota.bucket` di audit).

**Rotasi** membuat access key baru dengan izin yang sama, lalu langsung mencabut key lama (termasuk URL presigned yang ditandatangani dengan key lama). CI/CD variable diperbarui; aplikasi perlu di-deploy ulang. Audit `credential.rotate` mencatat key baru dan key yang dicabut.

**Hapus** membuat backup akhir dulu (gagal = tidak dihapus), lalu mengosongkan bucket, menghapus bucket, key tenant, dan CI/CD variable.

**CI/CD variable** (prefiks = nama dalam huruf besar, scope = environment):

| Key | Isi | Masked |
|---|---|---|
| `<NAMA>_S3_ENDPOINT` | `PUBLIC_S3_HOST:PUBLIC_S3_PORT`, mis. `db.internal:3020` (format minio-go: tanpa skema) | tidak |
| `<NAMA>_S3_PUBLIC_URL` | `PUBLIC_S3_URL`, mis. `https://files.example.com`, untuk presigner (hanya bila diisi) | tidak |
| `<NAMA>_S3_REGION` | `us-east-1` | tidak |
| `<NAMA>_S3_BUCKET` | `p42-staging-files` | tidak |
| `<NAMA>_S3_ACCESS_KEY` | `GK…` | tidak |
| `<NAMA>_S3_SECRET_KEY` | 64 hex | **ya** |
| `<NAMA>_S3_USE_SSL` | `false` (endpoint internal) | tidak |
| `<NAMA>_S3_PUBLIC_BASE_URL` | `PUBLIC_S3_WEB_URL/<bucket>/`, mis. `https://files.example.com/p42-prod-assets/`. **Hanya selama bucket publik**; dihapus saat dikembalikan ke privat | tidak |

Aplikasi harus memakai **path-style** (minio-go otomatis untuk endpoint non-AWS) dan **tidak boleh** mencoba `MakeBucket`: bucket sudah ada, dan key tenant tidak berhak membuat bucket.

### Konfigurasi DataDock

Tambahkan ke `APP_ENV_FILE` (lihat [deploy/app.env.example](deploy/app.env.example)):

```bash
ENGINES=postgres,mariadb,mongo,s3          # s3 harus disebut; default tanpa s3
S3_ADMIN_URL=http://db.internal:3023
S3_ADMIN_TOKEN=<admin_token dari garage.toml di server Garage>
S3_ENDPOINT=http://db.internal:3020
PUBLIC_S3_HOST=db.internal
PUBLIC_S3_PORT=3020
PUBLIC_S3_URL=https://files.example.com
PUBLIC_S3_WEB_URL=https://files.example.com  # bucket publik; kosong = sakelar publik disembunyikan
```

`/health` memuat `s3`; Garage mati → health 503 dan pembuatan bucket gagal bersih (status `failed`, bisa diulang).

### Instalasi di server

Script ada di [deploy/garage/](deploy/garage/): `install.sh` (idempoten, juga memasang proxy publik), `garage.toml.template`, `garage.service`, `public-proxy/`, `check.sh`, `check-public.sh`, `check-public-web.sh`. Dijalankan oleh operator dengan sudo.

1. **Disk data (disarankan).** Bila database di server punya LV sendiri (`/var/lib/postgresql`, dst.). Samakan untuk Garage supaya objek tidak memenuhi disk root:
   ```bash
   sudo vgs vg_data                                   # pastikan ruang kosong cukup
   sudo lvcreate -L 50G -n lv_garage vg_data
   sudo mkfs.ext4 -L garage /dev/vg_data/lv_garage
   sudo mkdir -p /var/lib/garage
   echo '/dev/mapper/vg_data-lv_garage /var/lib/garage ext4 defaults,noatime 0 2' | sudo tee -a /etc/fstab
   sudo mount /var/lib/garage
   ```
   Tanpa langkah ini data tetap jalan di disk root (installer memberi peringatan).
2. **Pasang:** dari checkout repo DataDock di server, `sudo CAPACITY=50G bash deploy/garage/install.sh`. Script mengambil binary dari image resmi `dxflrs/garage` yang dipin dengan digest, memeriksa sha256, membuat user `garage`, `/etc/garage/garage.toml` (secret acak, `0640 root:garage`, tidak dicetak), unit systemd, lalu layout satu node.
3. **Cek:** `sudo bash deploy/garage/check.sh` memeriksa bind port (RPC hanya loopback, admin hanya docker0) dan menjalankan `test/garage.test.ts` di container Bun sekali pakai: isolasi antar bucket, quota keras, read-only/blocked, rotasi, backup, hapus. Bucket dan key uji (`tst-*`) dihapus lagi. Harus berakhir `SEMUA LOLOS`.
4. **DataDock:** salin `admin_token` ke `S3_ADMIN_TOKEN` di `APP_ENV_FILE` tanpa menempelkannya di chat atau log (`sudo grep ^admin_token /etc/garage/garage.toml`), tambahkan `s3` ke `ENGINES` dan variable di atas, lalu deploy ulang `deploy_prod`.

### Backup dan pemulihan

- **Per bucket (DataDock):** job `backup-daily` membuat `BACKUP_DIR/s3/<bucket>/<waktu>-daily.tar.gz` berisi `objects/<key>` dan `manifest.json` (key asli dan ukuran; key yang tidak aman sebagai path, mis. berisi `..`, disimpan di `unsafe/<n>`). Retensi sama dengan database (`BACKUP_RETENTION_DAYS`). Pulihkan dengan key platform atau key tenant:
  ```bash
  mkdir r && tar -xzf p42-staging-files/<waktu>-daily.tar.gz -C r
  aws --endpoint-url http://127.0.0.1:3020 s3 sync r/objects/ s3://p42-staging-files/
  ```
  (cara ini diuji di spike uji 5: hasil byte-identik). Objek di `unsafe/` diunggah satu per satu sesuai `manifest.json`.
- **Metadata server:** Garage membuat snapshot metadata otomatis tiap 6 jam (`metadata_auto_snapshot_interval`) di `/var/lib/garage/meta/snapshots/`; manual: `sudo -u garage garage -c /etc/garage/garage.toml meta snapshot`. Bila sqlite metadata rusak, hentikan service dan ikuti [panduan pemulihan Garage](https://garagehq.deuxfleurs.fr/documentation/operations/recovering/).
- **Config:** `/etc/garage/garage.toml` memuat `rpc_secret` dan `admin_token`. Simpan salinannya di tempat rahasia yang sama dengan `ENCRYPTION_KEY`; tanpa itu data tetap ada tetapi token admin harus dibuat ulang dan `S3_ADMIN_TOKEN` diperbarui.

### Upgrade Garage

1. Baca catatan rilis; versi major baru bisa butuh `garage migrate`.
2. Uji lokal: jalankan image baru (`dxflrs/garage:vX`) dan `GARAGE_TEST_ADMIN_URL=... GARAGE_TEST_ADMIN_TOKEN=... GARAGE_TEST_S3_URL=... bun test test/garage.test.ts`.
3. Ganti `GARAGE_VERSION`, `GARAGE_IMAGE` (digest) dan `GARAGE_SHA256` di `install.sh` (sha256 dari `docker cp <container>:/garage - | tar -xO garage | sha256sum`), commit.
4. Di server: `sudo -u garage garage -c /etc/garage/garage.toml meta snapshot`, lalu `sudo bash deploy/garage/install.sh` (binary lama disimpan di `/usr/local/bin/garage.prev`, config tidak disentuh, service di-restart), lalu `sudo bash deploy/garage/check.sh`.
5. Rollback: `sudo mv /usr/local/bin/garage.prev /usr/local/bin/garage && sudo systemctl restart garage` (hanya aman bila versi baru belum memigrasi metadata).

### Host publik untuk URL presigned: `files.example.com`

URL presigned ditandatangani untuk host publik, jadi proxy **harus meneruskan header `Host` apa adanya** (spike uji 3: Host ditimpa → 403). Disarankan memakai **tunnel Cloudflare tersendiri** (mis. `datadock-files`) dengan CNAME `files.example.com`, terpisah dari tunnel aplikasi lain, supaya deploy aplikasi lain tidak memutus URL presigned.

Uji: `sudo bash deploy/garage/check-public.sh https://files.example.com` membuat bucket + key sementara, menjalankan presigned PUT dan GET lewat host publik, lalu menghapusnya lagi.

### Bucket publik dan file browser

Garage tidak punya bucket policy/ACL, dan API S3-nya menolak request anonim. Bucket publik memakai fitur **website** Garage: endpoint `[s3_web]` (127.0.0.1:3022) yang menyajikan isi bucket read-only tanpa tanda tangan, hanya untuk bucket yang *website access*-nya dinyalakan DataDock. Endpoint itu memilih bucket dari header `Host` (`<bucket>.web.garage`), jadi proxy kecil [deploy/garage/public-proxy/](deploy/garage/public-proxy/) (nginx, 127.0.0.1:3024) menerjemahkan path-style:

| Request ke `files.example.com` | Diteruskan ke |
|---|---|
| Header `Authorization`, atau `X-Amz-Signature`/`X-Amz-Credential` di query (URL presigned) | API S3 `:3020`, URI dan `Host` apa adanya (SigV4 tetap cocok) |
| `GET`/`HEAD` lainnya: `/<bucket>/<key>` | website `:3022`, `Host: <bucket>.web.garage`, path `/<key>`; ditambah `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, `Referrer-Policy: no-referrer` |
| Method lain tanpa tanda tangan (PUT, DELETE, OPTIONS/preflight CORS) | API S3 `:3020` (yang anonim ditolak) |

Desain: satu host (`files.example.com`) untuk URL presigned dan bucket publik, tanpa hostname atau DNS per bucket. Header CSP `sandbox` menjalankan HTML tenant di origin opaque, jadi host ini tidak bisa dipakai membaca cookie atau data origin lain.

**Di DataDock.** Pengaturan bucket (khusus Maintainer) punya sakelar *Akses publik* dengan dialog konfirmasi. Menyalakan = `UpdateBucket websiteAccess` (index `index.html`), kolom `databases.public`, audit `bucket.public`/`bucket.private`, dan CI/CD variable `<NAMA>_S3_PUBLIC_BASE_URL`. Bucket `read_only`/`blocked` karena quota tetap bisa dibaca publik. Bucket yang dihapus dimatikan website-nya dulu sebelum dikosongkan. Daftar isi bucket tidak pernah publik (directory listing tidak ada di Garage web), dan akses publik per folder/file tidak didukung: pakai bucket terpisah.

**Tab File** (Developer dan Maintainer, keputusan 5 Nov 2026): daftar per folder (`ListObjectsV2` dengan delimiter `/`, 200 per halaman), buat folder (objek kosong berakhiran `/`), unggah, unduh, salin URL publik, hapus (maks. 100 key per permintaan; folder kosong bisa dihapus, folder berisi tidak). Semua operasi memakai **access key bucket itu sendiri**, jadi izin read_only/blocked dari quota ikut berlaku. Unggah dan unduh tidak lewat container: DataDock membuat URL presigned 15 menit (PUT) / 5 menit (GET, `Content-Disposition: attachment`) untuk `PUBLIC_S3_URL`, lalu browser langsung ke Garage. Untuk unggah dari browser DataDock memasang aturan CORS bucket (origin `PUBLIC_URL` saja) saat unggah pertama per proses; `PutBucketCors` butuh izin owner, jadi key platform diberi owner sebentar lalu dicabut. CSP DataDock mengizinkan `connect-src` ke origin `PUBLIC_S3_URL`. Batas 95 MB per file (Cloudflare Free 100 MB) dan sisa quota project dicek sebelum URL dibuat. Audit: `object.upload` (saat URL unggah diberikan), `object.folder`, `object.delete`; melihat daftar dan unduh tidak dicatat.

#### Pemasangan di server (sekali, operator dengan sudo)

Jadwalkan di luar jam sibuk: langkah 1 me-restart Garage (S3 putus beberapa detik untuk semua project), langkah 3 me-restart tunnel `files.example.com`.

1. Dari checkout repo DataDock terbaru di server: `sudo bash deploy/garage/install.sh` (menambahkan `[s3_web]` ke `/etc/garage/garage.toml` bila belum ada dan memasang proxy publik).
2. `sudo bash deploy/garage/check.sh`: 3022 dan 3024 harus hanya `127.0.0.1`, proxy aktif, uji driver lolos. Lalu uji proxy tanpa tunnel: `sudo bash deploy/garage/check-public-web.sh http://127.0.0.1:3024`.
3. Arahkan ingress tunnel `files.example.com` ke `http://127.0.0.1:3024` (simpan salinan config lama), lalu restart service cloudflared-nya.
4. Uji lewat tunnel: `sudo bash deploy/garage/check-public.sh` (presigned tetap jalan) dan `sudo bash deploy/garage/check-public-web.sh` (bucket publik terbaca tanpa tanda tangan).
5. Atur `PUBLIC_S3_WEB_URL: https://files.example.com` di `mci.yml` (bukan rahasia), lalu deploy DataDock (`mci:deploy:prod`).

**Rollback:** kembalikan ingress tunnel ke `http://127.0.0.1:3020` dan restart cloudflared (URL presigned langsung kembali seperti sebelumnya; bucket publik tidak terbaca lagi).

**Cache Cloudflare.** File publik bisa di-cache Cloudflare. Mengembalikan bucket ke privat atau menghapus file langsung ditolak Garage, tetapi salinan di cache baru hilang setelah kedaluwarsa; purge cache bila perlu.
