// GitLab palsu untuk mencoba UI tanpa GitLab lab (HANYA dev). Dipakai lewat compose.dev.yml.
import { startFakeGitlab } from '../test/fake-gitlab.ts'

const g = startFakeGitlab(process.env.GITLAB_BOT_TOKEN ?? 'dev-bot-token', Number(process.env.FAKE_GITLAB_PORT ?? 8929))
g.addUser(1, 'dev'); g.addUser(2, 'maintainer'); g.addUser(3, 'ops'); g.addUser(4, 'reporter')
g.addProject(1001, 'lab-mci/sistem-presensi'); g.addProject(1002, 'lab-mci/riset-iot')
g.setMember(1001, 1, 30); g.setMember(1001, 2, 40); g.setMember(1001, 4, 20); g.setMember(1002, 2, 50)
g.addGroupMember('lab-mci/devops', 3)
// Banyak project di beberapa grup, untuk mencoba favorit, pencarian, dan pagination dashboard serta halaman quota
const SAMPLE: Record<string, string[]> = {
  'lab-mci/riset': ['deteksi-banjir', 'klasifikasi-citra', 'nlp-sentimen', 'smart-farming', 'prediksi-cuaca'],
  'praktikum/basis-data': ['kelompok-01', 'kelompok-02', 'kelompok-03', 'kelompok-04', 'kelompok-05', 'kelompok-06'],
  'ta-2026': ['sistem-antrian', 'marketplace-umkm', 'e-voting', 'monitoring-server', 'aplikasi-kos', 'chatbot-akademik', 'absensi-wajah',
    'perpustakaan-digital', 'tracking-armada', 'sistem-pakar-tanaman', 'portal-alumni', 'ujian-online'],
}
let sampleId = 2001
for (const [group, names] of Object.entries(SAMPLE)) for (const name of names) {
  g.addProject(sampleId, `${group}/${name}`)
  // Kontribusi user dev di beberapa project, untuk bagian "Kontribusimu" di dashboard
  if (sampleId % 4 === 0) g.addContribution(1, sampleId)
  g.setMember(sampleId++, 1, 30)
}
g.addContribution(1, 1001)
g.setBotExpiry(new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10))
console.log(`GitLab palsu di ${g.url} — user: dev (Developer), maintainer, ops (admin), reporter`)

// Aplikasi di platform deploy MCI (APP_CONTROL=true): sistem-presensi sudah pindah, riset-iot masih pipeline lama.
// Job ops yang dijalankan berjalan sendiri: antre, menunggu lock, tahap engine, selesai.
const OPS = (env: string) => ['status', 'logs', 'restart', 'start', 'stop'].map(a => ({ name: `mci:ops:${env}:${a}`, status: 'manual' }))
g.addPipeline(1001, 'staging', [{ name: 'mci:build', status: 'success' }, { name: 'mci:deploy:staging', status: 'success' }, ...OPS('staging')])
g.addPipeline(1001, 'main', [{ name: 'mci:build', status: 'success' }, { name: 'mci:deploy:prod', status: 'failed' }, ...OPS('prod')])
g.addPipeline(1002, 'staging', [{ name: 'deploy_staging', status: 'success' }])
g.setJobRunner(id => {
  const j = g.job(id)
  const [, env, action] = j.name.split(':').slice(1)
  const c = `${env}-presensi-app-blue`
  const steps: [number, () => void][] = [
    [4000, () => g.updateJob(id, { status: 'running', started_at: new Date().toISOString(), trace: '$ set -e # collapsed multi-line command\n::mci-stage::verify\n' })],
    [2500, () => g.updateJob(id, { trace: j.trace + '::mci-stage::waiting-lock\n==> waiting for apply of presensi-app by maintainer (job 812, since 2026-10-30T10:02:11Z) to finish in presensi-app\n' })],
  ]
  if (action === 'status') steps.push([3000, () => g.updateJob(id, { trace: j.trace + `demo/sample-app in ${env}: version 1a2b3c4d (deployed 2026-10-30T09:58:00Z by maintainer)\n  app          ${c}  running    health=-   since=2026-10-30T10:05:12\n  https://${env === 'prod' ? '' : 'stage-'}presensi.example.com\n  releases kept for rollback: 1a2b3c4d, 9f8e7d6c\n` })])
  else if (action === 'logs') steps.push([3000, () => g.updateJob(id, { trace: j.trace + Array.from({ length: 40 }, (_, i) => `2026-10-30T10:0${i % 10}:00Z INFO GET /api/presensi/${i} 200 ${12 + i}ms`).join('\n') + '\n' })])
  else {
    steps.push([3000, () => g.updateJob(id, { trace: j.trace + `::mci-stage::${{ restart: 'restarting', start: 'starting', stop: 'stopping' }[action as 'restart']}\n==> ${action} ${c}\n` })])
    if (action !== 'stop') steps.push([5000, () => g.updateJob(id, { trace: j.trace + `::mci-stage::health\n==> waiting for ${c} to become healthy\n` })])
  }
  const fail = action === 'start' && env === 'prod'
  steps.push([3000, () => g.updateJob(id, fail
    ? { status: 'failed', duration: 20, trace: j.trace + `ERROR: ${c} did not become healthy after start: the container stopped (exit code 1)\n--- last log lines ---\nError: connect ECONNREFUSED 172.16.0.66:5432\n` }
    : { status: 'success', duration: 17, trace: j.trace + `::mci-stage::done\n==> ${action} ${c}: done\nCleaning up project directory and file based variables\nJob succeeded\n` })])
  let at = 0
  for (const [delay, fn] of steps) setTimeout(fn, at += delay)
})
