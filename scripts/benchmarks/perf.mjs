// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { buildRenderer } from './perf-build.mjs'
import { runLive, runRenderer, runTurn } from './perf-run.mjs'
import { compare, measure, scenarios, workload } from './perf-report.mjs'

const { values } = parseArgs({ options: {
  quick: { type: 'boolean', default: false }, only: { type: 'string' },
  baseline: { type: 'string' }, help: { type: 'boolean' },
} })
if (values.help) {
  console.log('npm run perf -- [--quick] [--only=turn|chat|send|workbench|live] [--baseline=path/to/report.json]')
  process.exit(0)
}
if (values.only !== undefined && values.only !== 'live' && !scenarios.includes(values.only)) throw new Error('Unknown --only scenario')
if (values.baseline !== undefined && (values.quick || !values.baseline)) throw new Error('A comparison requires a formal run and a baseline report file')

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const selected = values.only ? [values.only] : scenarios
const plan = workload(values.quick)
const baseline = values.baseline ? JSON.parse(await readFile(values.baseline, 'utf8')) : null
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim()
const require = createRequire(import.meta.url)
const root = path.resolve('.tmp/test-artifacts')
await mkdir(root, { recursive: true })
const directory = await mkdtemp(path.join(await realpath(root), `perf-${Date.now()}-`))
const scratch = await mkdtemp(path.join(directory, 'run-'))
const reportPath = path.join(directory, 'report.json')
const fingerprint = createHash('sha256')
for (const file of [
  'scripts/benchmarks/perf-build.mjs', 'scripts/benchmarks/perf-scenarios.mjs',
  'scripts/benchmarks/perf-report.mjs', 'scripts/benchmarks/perf-run.mjs',
  ...(selected.includes('live') ? ['electron/services/voice/test-support/live-desktop-performance.fixture.ts'] : []),
  'scripts/fixtures/chat-ui-benchmark/main.cjs', 'scripts/fixtures/chat-ui-benchmark/first-send-preload.cjs',
  'electron/services/persistence/database/active-turn-performance.fixture.ts',
  'electron/services/persistence/database/first-send-performance.fixture.ts',
  'src/frontends/default/chat/test-support/chat-ui-benchmark.fixture.tsx',
  'src/frontends/default/chat/test-support/chat-ui-benchmark-host.fixture.ts',
  'src/frontends/default/workbench/test-support/workbench-concurrency.fixture.tsx',
  'src/frontends/default/workbench/test-support/workbench-concurrency-host.fixture.ts',
  'src/frontends/default/workbench/test-support/first-send-performance.fixture.ts',
]) fingerprint.update((await readFile(file, 'utf8')).replaceAll('\r\n', '\n'))
const report = {
  createdAt: new Date().toISOString(), commit: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')),
  suite: { selected, fingerprint: fingerprint.digest('hex') }, plan, environment: {
    platform: process.platform, arch: process.arch, release: os.release(), cpu: os.cpus()[0].model,
    logicalCpus: os.cpus().length, memory: os.totalmem(), node: process.version,
    machine: createHash('sha256').update(os.hostname()).digest('hex'),
    electron: require('electron/package.json').version, vite: require('vite/package.json').version,
  },
  displays: {}, outcomes: {}, metrics: {}, ok: false,
}
console.log(`${plan.quick ? 'Smoke check' : 'Local performance run'} · ${report.commit.slice(0, 8)}${report.dirty ? ' (working tree)' : ''}\n${reportPath}`)
const pages = selected.filter(name => name !== 'turn' && name !== 'live')
let build
for (const name of selected) {
  console.log(`Running ${name}...`)
  const folder = path.join(scratch, name)
  await mkdir(folder)
  try {
    if (pages.includes(name)) {
      build ??= buildRenderer(scratch, pages)
      await build
    }
    const raw = name === 'live' ? await runLive(folder, plan)
      : name === 'turn' ? await runTurn(folder, plan) : await runRenderer(folder, name, plan)
    await writeFile(path.join(directory, name + '.json'), JSON.stringify(raw))
    if (raw.display) report.displays[name] = raw.display
    Object.assign(report.metrics, measure(name, raw, plan))
    report.outcomes[name] = { status: 'passed' }
    console.log(`${name} passed`)
  } catch (error) {
    const status = error.code === 'ERR_ASSERTION' ? 'check-failed' : 'invalid-run'
    report.outcomes[name] = { status, error: String(error) }
    console.error(`${name} ${status}: ${error.message}`)
    if (process.env.GITHUB_ACTIONS === 'true') console.log(`::warning::Performance scenario ${name} returned ${status}. See Windows verification logs.`)
  }
  await writeFile(reportPath, JSON.stringify(report, null, 2))
}
report.ok = selected.every(name => report.outcomes[name].status === 'passed')
if (!report.ok) process.exitCode = 1
else {
  if (values.baseline) {
    try {
      report.comparison = { commit: baseline.commit, changes: compare(baseline, report) }
    } catch (error) {
      report.comparison = { error: String(error) }
      console.error(String(error))
      process.exitCode = 1
    }
  }
  // Only the private child created for this run contains throwaway Vite
  // output, profiles and SQLite files. Keep raw measurements beside the report.
  if (path.dirname(await realpath(scratch)) === directory && path.basename(scratch).startsWith('run-')) {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(error => console.warn(error.message))
  }
}
await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n')
if (!plan.quick) {
  const table = {}
  for (const [key, stats] of Object.entries(report.metrics)) {
    const diff = report.comparison?.changes?.[key]
    const live = key.startsWith('live.')
    if (!diff && !live && !/totalMs|firstModelMs|workspaceAssetsMs|saveSyncMs|maxSaveSyncMs|loadForTurnMs|completedMs|userMessageMs|stream-input|active-input|session-switch/.test(key)) continue
    const digits = live ? 4 : 2
    const row = { p50: stats.p50.toFixed(digits), p95: stats.p95?.toFixed(digits) ?? '-', max: stats.max.toFixed(digits) }
    if (diff) Object.assign(row, {
      delta50: diff.deltaP50.toFixed(digits), delta95: diff.deltaP95?.toFixed(digits) ?? '-',
      deltaMax: (stats.max - baseline.metrics[key].max).toFixed(digits), review: diff.shiftedHigher ? 'higher' : '',
    })
    table[key] = row
  }
  console.table(table)
}
console.log(`Report: ${reportPath}`)
