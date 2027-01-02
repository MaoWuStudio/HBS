// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const defaultRepositoryRoot = path.resolve(path.dirname(scriptPath), '../..')
const testFilePattern = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/u

function runGit(repositoryRoot, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    if (allowFailure) return null
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`)
  }
  return result.stdout
}

export function listTrackedTestFiles(repositoryRoot = defaultRepositoryRoot) {
  const root = path.resolve(repositoryRoot)
  return runGit(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.replaceAll('\\', '/'))
    .filter((entry) => testFilePattern.test(entry) && fs.existsSync(path.join(root, ...entry.split('/'))))
    .sort()
}

function listUntrackedTestFiles(repositoryRoot) {
  const root = path.resolve(repositoryRoot)
  return runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.replaceAll('\\', '/'))
    .filter((entry) => testFilePattern.test(entry) && fs.existsSync(path.join(root, ...entry.split('/'))))
}

function parseNullDelimitedNameStatus(raw) {
  const tokens = raw.split('\0')
  const entries = []
  let index = 0
  while (index < tokens.length) {
    const status = tokens[index]
    if (!status) {
      index += 1
      continue
    }
    if (status.startsWith('R') || status.startsWith('C')) {
      const previousPath = (tokens[index + 1] ?? '').replaceAll('\\', '/')
      const targetPath = (tokens[index + 2] ?? '').replaceAll('\\', '/')
      entries.push({ status: status[0], previousPath, targetPath })
      index += 3
    } else {
      const targetPath = (tokens[index + 1] ?? '').replaceAll('\\', '/')
      entries.push({ status: status[0], previousPath: targetPath, targetPath })
      index += 2
    }
  }
  return entries
}

function readGitFileLineCount(repositoryRoot, ref, relativePath) {
  if (!relativePath) return null
  const content = runGit(repositoryRoot, ['show', `${ref}:${relativePath}`], { allowFailure: true })
  if (content === null) return null
  return content.split(/\r?\n/u).length
}

const localRequestBuilderPattern =
  /(?:(?:function\s+\w+|const\s+\w+\s*=)\s*\((?:\([^()]*\)|[^()])*\)\s*:\s*(?:Readonly<)?HarnessModelRequest>?(?:\s*=>\s*(?:\(\s*(?:Object\.freeze\(\s*)?\{(?!\s*\.\.\.)|\{\s*return\s+(?:Object\.freeze\(\s*)?\{(?!\s*\.\.\.))|\s*\{\s*return\s+(?:Object\.freeze\(\s*)?\{(?!\s*\.\.\.))|\b(?:const|let)\s+\w+\s*:\s*(?:Readonly<)?HarnessModelRequest>?\s*=\s*(?:Object\.freeze\(\s*)?\{(?!\s*\.\.\.))/su
const localProviderConfigBuilderPattern =
  /(?:(?:function\s+\w+|const\s+\w+\s*=)\s*\((?:\([^()]*\)|[^()])*\)\s*:\s*(?:Readonly<)?ProviderConfig>?(?:\s*=>\s*(?:\(\s*(?:Object\.freeze\(\s*)?\{(?!\s*\.\.\.)|\{\s*return\s+(?:Object\.freeze\(\s*)?\{(?!\s*\.\.\.))|\s*\{\s*return\s+(?:Object\.freeze\(\s*)?\{(?!\s*\.\.\.))|\b(?:const|let)\s+\w+\s*:\s*(?:Readonly<)?ProviderConfig>?\s*=\s*(?:Object\.freeze\(\s*)?\{(?!\s*\.\.\.))/su
const adHocElectronMockPattern = /^\s*vi\.mock\(['"]electron['"]/mu
const ALLOWED_PORTABLE_DOM_TS_TESTS = new Set([
  'src/components/ui/portable/calendar.test.ts',
  'src/components/ui/portable/controls.test.ts',
])
const ALLOWED_ADHOC_ELECTRON_MOCK_FILES = new Set([
  'scripts/smoke/renderer-host-bridge.test.mjs',
])

export function inspectTestHygiene({
  repositoryRoot = defaultRepositoryRoot,
  baseRef,
} = {}) {
  const root = path.resolve(repositoryRoot)
  const testFiles = listTrackedTestFiles(root)
  const metrics = {
    totalFiles: 0,
    totalLines: 0,
    fragmentsLt80: 0,
    small80To199: 0,
    cohesive200To999: 0,
    giantsGe1000: 0,
    giantsGe2000: 0,
    localRequestBuilders: 0,
    localProviderConfigBuilders: 0,
    electronMocks: 0,
    jsdomPragmas: 0,
    totalViMocks: 0,
  }
  const largest = []
  const errors = []
  const warnings = []

  for (const relative of testFiles) {
    const absolute = path.join(root, ...relative.split('/'))
    if (!fs.existsSync(absolute)) continue
    const content = fs.readFileSync(absolute, 'utf8')
    const lines = content.split(/\r?\n/u).length
    metrics.totalFiles += 1
    metrics.totalLines += lines
    if (lines < 80) metrics.fragmentsLt80 += 1
    else if (lines < 200) metrics.small80To199 += 1
    else if (lines < 1000) metrics.cohesive200To999 += 1
    else {
      metrics.giantsGe1000 += 1
      if (lines >= 2000) {
        metrics.giantsGe2000 += 1
        if (!baseRef) warnings.push(`${relative} is ${lines} lines (>= 2000); split into cohesive subdomain suites`)
      }
    }
    largest.push({ file: relative, lines })

    if (
      /\bHarnessModelRequest\b/u.test(content)
      && !/\bcreateTestHarnessModelRequest\b/u.test(content)
      && localRequestBuilderPattern.test(content)
    ) {
      metrics.localRequestBuilders += 1
    }
    if (
      /\bProviderConfig\b/u.test(content)
      && !/\bcreateTestProviderConfig\b/u.test(content)
      && localProviderConfigBuilderPattern.test(content)
    ) {
      metrics.localProviderConfigBuilders += 1
    }
    if (adHocElectronMockPattern.test(content) && !/\bcreateElectronMock\b/u.test(content)) {
      metrics.electronMocks += 1
      if (!ALLOWED_ADHOC_ELECTRON_MOCK_FILES.has(relative)) {
        warnings.push(`${relative} mocks "electron" ad-hoc; use createElectronMock from electron/test-support/electron-mock.ts`)
      }
    }
    if (/@vitest-environment\s+jsdom/.test(content)) {
      metrics.jsdomPragmas += 1
      if (/^(?:src|plugins)\/.*\.test\.ts$/u.test(relative) && !ALLOWED_PORTABLE_DOM_TS_TESTS.has(relative)) {
        errors.push(`${relative} uses @vitest-environment jsdom in a .test.ts file; rename to .test.tsx so it runs in the jsdom Vitest project`)
      }
    }
    const mocks = content.match(/vi\.mock\(/gu)
    if (mocks) metrics.totalViMocks += mocks.length
  }

  largest.sort((left, right) => right.lines - left.lines)

  if (baseRef) {
    const diffOut = runGit(root, ['diff', '--name-status', '-z', baseRef])
    const changedEntries = parseNullDelimitedNameStatus(diffOut)
    const seenTargets = new Set(changedEntries.map((entry) => entry.targetPath))
    for (const untracked of listUntrackedTestFiles(root)) {
      if (!seenTargets.has(untracked)) {
        changedEntries.push({ status: 'A', previousPath: null, targetPath: untracked })
        seenTargets.add(untracked)
      }
    }

    for (const entry of changedEntries) {
      const target = entry.targetPath
      if (!testFilePattern.test(target) || entry.status === 'D') continue
      const absolute = path.join(root, ...target.split('/'))
      if (!fs.existsSync(absolute)) continue
      const content = fs.readFileSync(absolute, 'utf8')
      const lines = content.split(/\r?\n/u).length

      if (entry.status === 'A') {
        if (lines < 80) {
          warnings.push(`Added tiny test file (${lines} lines): ${target} — consider merging into a domain suite`)
        } else if (lines >= 2000) {
          warnings.push(`Added giant test file (${lines} lines): ${target} — split by subdomain`)
        } else if (lines >= 1000) {
          warnings.push(`Added oversized test file (${lines} lines): ${target} — consider splitting by subdomain`)
        }
        continue
      }

      if (lines >= 1000) {
        const baseLines = readGitFileLineCount(root, baseRef, entry.previousPath)
        if (baseLines === null) {
          warnings.push(`Oversized test file touched (${lines} lines): ${target} — consider splitting by subdomain`)
        } else if (lines > baseLines) {
          warnings.push(`Oversized test file grew (${baseLines} -> ${lines} lines): ${target} — consider splitting by subdomain`)
        }
      }
    }
  }

  return {
    metrics,
    largest: largest.slice(0, 10),
    warnings,
    errors,
  }
}

function parseArgs(argv) {
  let baseRef
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') json = true
    else if (arg === '--base' && argv[index + 1]) {
      baseRef = argv[index + 1]
      index += 1
    } else if (arg.startsWith('--base=')) {
      baseRef = arg.slice('--base='.length)
    }
  }
  return { baseRef, json }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const { baseRef, json } = parseArgs(process.argv.slice(2))
  const report = inspectTestHygiene({ baseRef })
  if (json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    const { metrics } = report
    console.log('Test hygiene summary:')
    console.log(`- Files: ${metrics.totalFiles} (${metrics.totalLines.toLocaleString('en-US')} lines)`)
    console.log(`- Distribution: <80L=${metrics.fragmentsLt80}, 80-199L=${metrics.small80To199}, 200-999L=${metrics.cohesive200To999}, >=1000L=${metrics.giantsGe1000}, >=2000L=${metrics.giantsGe2000}`)
    console.log(`- Duplication signals: localRequestBuilders=${metrics.localRequestBuilders}, localProviderConfigBuilders=${metrics.localProviderConfigBuilders}, electronMocks=${metrics.electronMocks}, jsdomPragmas=${metrics.jsdomPragmas}, vi.mockCalls=${metrics.totalViMocks}`)
    if (report.warnings.length > 0) {
      console.log('- Test hygiene warnings:')
      for (const warning of report.warnings) console.log(`  * ${warning}`)
    }
    if (report.errors.length > 0) {
      console.error('- Blocking test hygiene violations:')
      for (const error of report.errors) console.error(`  * ${error}`)
    }
  }
  if (report.errors.length > 0) {
    process.exitCode = 1
  }
}
