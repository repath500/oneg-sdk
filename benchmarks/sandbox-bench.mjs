// Live sandbox lifecycle benchmark: Boat Sandbox vs Vercel Sandbox.
// Measures cold VM boot, file upload + readback sync, Node exec, deny-egress check, and teardown.
// Usage: node benchmarks/sandbox-bench.mjs --live <1-5> <output.json>
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createSandboxDriver } from '../index.mjs'

const [flag, repsStr, output] = process.argv.slice(2)
if (flag !== '--live' || !/^[1-5]$/.test(repsStr) || !output) {
  console.error('Usage: node benchmarks/sandbox-bench.mjs --live <1-5> <output.json>')
  process.exit(2)
}
const reps = Number(repsStr)
const { VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId, VERCEL_PROJECT_ID: projectId, BOAT_API_KEY: boatKey } = process.env

const drivers = []
if (token && teamId && projectId) {
  drivers.push(createSandboxDriver({ id: 'vercel', tier: 'small', credentials: { token, teamId, projectId } }))
}
if (boatKey) {
  drivers.push(createSandboxDriver({ id: 'boat', tier: 'small', credentials: { apiKey: boatKey } }))
}
if (!drivers.length) {
  console.error('Provide VERCEL_TOKEN+VERCEL_TEAM_ID+VERCEL_PROJECT_ID and/or BOAT_API_KEY')
  process.exit(2)
}

const sampleFiles = {
  'README.md': '# ONeg Sandbox Benchmark\n',
  'a.mjs': '// padding\n'.repeat(40) + 'export const a = 1\n',
  'b.mjs': '// padding\n'.repeat(40) + 'export const b = 2\n',
  'c.mjs': '// padding\n'.repeat(40) + 'export const c = 3\n',
  'check.mjs': `import { a } from './a.mjs'; import { b } from './b.mjs'; import { c } from './c.mjs'; console.log(a + b + c);\n`
}

const now = () => performance.now()
const ms = start => Math.round(now() - start)

async function runOnce(driver, rep) {
  const runId = `bench_${driver.id}_${rep}_${randomUUID().slice(0, 8)}`
  const totalStart = now()
  let guest
  let bootMs = 0
  let syncMs = 0
  let execMs = 0
  let egressCheckMs = 0
  let closeMs = 0
  let outboundBlocked = null
  let execOk = false
  try {
    const tBoot = now()
    guest = await driver.create({ runId, timeoutMs: 120_000 })
    bootMs = ms(tBoot)

    const tSync = now()
    await guest.writeFiles(sampleFiles)
    const backs = await Promise.all(Object.keys(sampleFiles).map(p => guest.readFile(p)))
    const syncOk = backs.every((txt, i) => txt === Object.values(sampleFiles)[i])
    syncMs = ms(tSync)
    if (!syncOk) throw new Error('Readback mismatch')

    const tExec = now()
    const runRes = await guest.run({ cmd: 'node', args: ['check.mjs'], timeoutMs: 30_000 })
    execMs = ms(tExec)
    execOk = runRes.exitCode === 0 && runRes.stdout.trim() === '6'

    const tEgress = now()
    const netRes = await guest.run({
      cmd: 'node',
      args: ['-e', 'fetch("https://example.com",{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(1),()=>process.exit(0))'],
      timeoutMs: 10_000
    })
    egressCheckMs = ms(tEgress)
    outboundBlocked = netRes.exitCode === 0
  } finally {
    if (guest) {
      const tClose = now()
      await guest.close()
      closeMs = ms(tClose)
    }
  }
  const totalMs = ms(totalStart)
  const row = {
    provider: driver.id,
    tier: 'small',
    repetition: rep,
    bootMs,
    syncMs,
    execMs,
    egressCheckMs,
    closeMs,
    totalMs,
    execOk,
    outboundBlocked
  }
  console.log(driver.id.padEnd(7), rep, JSON.stringify(row))
  return row
}

const trials = []
for (let rep = 1; rep <= reps; rep++) {
  const batch = await Promise.all(drivers.map(d => runOnce(d, rep)))
  trials.push(...batch)
}

const median = arr => {
  const s = [...arr].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

const summary = {}
for (const d of drivers) {
  const rows = trials.filter(t => t.provider === d.id)
  summary[d.id] = {
    samples: rows.length,
    bootMedianMs: median(rows.map(r => r.bootMs)),
    syncMedianMs: median(rows.map(r => r.syncMs)),
    execMedianMs: median(rows.map(r => r.execMs)),
    closeMedianMs: median(rows.map(r => r.closeMs)),
    totalMedianMs: median(rows.map(r => r.totalMs)),
    allExecOk: rows.every(r => r.execOk),
    allOutboundBlocked: rows.every(r => r.outboundBlocked)
  }
}

writeFileSync(output, JSON.stringify({ date: new Date().toISOString(), node: process.version, summary, trials }, null, 2) + '\n')
console.log('SUMMARY:', JSON.stringify(summary, null, 2))
