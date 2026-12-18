// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { listTrackedTestFiles } from './check-test-hygiene.mjs'

const scriptPath = fileURLToPath(import.meta.url)
const defaultRepositoryRoot = path.resolve(path.dirname(scriptPath), '../..')
const defaultVitestBin = path.join(defaultRepositoryRoot, 'node_modules/vitest/vitest.mjs')

const FAST_PROJECTS = new Set(['node', 'jsdom'])
const STANDALONE_EXTENSION_TEST_PATTERN = /^extensions\/[^/]+\/(?:runtime\/packages\/[^/]+\/|ui\/)?test\/[^/]+\.test\.ts$/u
const CONDITIONAL_ENV_SMOKE_FILES = [
  'electron/services/tools/runtime-command/runtime-command-windows-sandbox-smoke.spec.ts',
]
const CORE_PROVIDER_DIRECTORIES = [
  'electron/services/providers/anthropic',
  'electron/services/providers/openai-responses',
  'electron/services/providers/openai-compatible',
  'electron/services/providers/google-generate-content',
]
const FOCUSED_SUITE_IDENTIFIERS = new Set(['describe', 'it', 'test', 'suite', 'context', 'bench'])

function toRepoPath(root, target) {
  return path.relative(root, target).replaceAll('\\', '/')
}

function listVitestProjectFiles(cwd, configFile, vitestBin = defaultVitestBin) {
  const result = spawnSync(
    process.execPath,
    [vitestBin, 'list', '--config', configFile, '--filesOnly', '--json'],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`vitest list (${configFile} in ${cwd}) failed: ${result.stderr.trim() || result.stdout.trim()}`)
  }
  const stdout = result.stdout.trim()
  const jsonStart = stdout.indexOf('[')
  if (jsonStart < 0) {
    throw new Error(`Unexpected vitest list output in ${cwd}: ${stdout}`)
  }
  return JSON.parse(stdout.slice(jsonStart))
}

function getPropertyAccessName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text
  }
  return null
}

function getRootIdentifierName(expression) {
  let current = expression
  while (current) {
    if (ts.isIdentifier(current)) return current.text
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      current = current.expression
    } else if (ts.isCallExpression(current) || ts.isParenthesizedExpression(current)) {
      current = current.expression
    } else if (ts.isTaggedTemplateExpression(current)) {
      current = current.tag
    } else {
      return null
    }
  }
  return null
}

export function findFocusedTestCalls(source, fileName) {
  if (!/\bonly\b/u.test(source)) return []
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest)
  const hits = []
  const visit = (node) => {
    if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
      // Each call in a chain is visited separately. Stop at the preceding call
      // so it.only.each(rows)('name', fn) produces exactly one diagnostic.
      const callee = ts.isCallExpression(node) ? node.expression : node.tag
      let part = callee
      while (ts.isPropertyAccessExpression(part) || ts.isElementAccessExpression(part) || ts.isParenthesizedExpression(part)) {
        if (getPropertyAccessName(part) === 'only' && FOCUSED_SUITE_IDENTIFIERS.has(getRootIdentifierName(part))) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          hits.push({ line: line + 1, expression: callee.getText(sourceFile) })
          break
        }
        part = part.expression
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return hits
}

export function stripsElectronRunAsNode(source, fileName) {
  if (!source.includes('ELECTRON_RUN_AS_NODE')) return false
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest)
  let found = false
  const visit = (node) => {
    if (found) return
    if (ts.isDeleteExpression(node) && getPropertyAccessName(node.expression) === 'ELECTRON_RUN_AS_NODE') {
      found = true
      return
    }
    if (
      ts.isPropertyAssignment(node)
      && ((ts.isIdentifier(node.name) && node.name.text === 'ELECTRON_RUN_AS_NODE')
        || (ts.isStringLiteralLike(node.name) && node.name.text === 'ELECTRON_RUN_AS_NODE'))
      && ts.isIdentifier(node.initializer)
      && node.initializer.text === 'undefined'
    ) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

export function checkTestDiscovery({
  repositoryRoot = defaultRepositoryRoot,
  vitestBin = defaultVitestBin,
  checkCoreProviderContracts = true,
} = {}) {
  const root = path.resolve(repositoryRoot)
  const errors = []
  const allTestFiles = listTrackedTestFiles(root)
  const allTestFileSet = new Set(allTestFiles)

  const rootConfigPath = path.join(root, 'vitest.config.mjs')
  const appEntries = listVitestProjectFiles(root, 'vitest.config.mjs', vitestBin)
  const appByFile = new Map()
  for (const entry of appEntries) {
    const relative = toRepoPath(root, entry.file)
    const projects = appByFile.get(relative) ?? []
    projects.push(entry.projectName ?? 'default')
    appByFile.set(relative, projects)
  }

  for (const [relative, projects] of appByFile.entries()) {
    if (projects.length > 1) {
      errors.push(`${relative} is collected multiple times by root vitest.config.mjs projects: ${projects.join(', ')}`)
    }
  }

  const workspaceDiscovered = new Set()
  for (const workspaceDir of ['packages/ai', 'packages/harness-core']) {
    const absoluteDir = path.join(root, ...workspaceDir.split('/'))
    const configPath = path.join(absoluteDir, 'vitest.config.mjs')
    if (!fs.existsSync(configPath)) continue
    const entries = listVitestProjectFiles(absoluteDir, 'vitest.config.mjs', vitestBin)
    const seen = new Set()
    for (const entry of entries) {
      const relative = toRepoPath(root, entry.file)
      if (seen.has(relative)) {
        errors.push(`${relative} is collected multiple times in ${workspaceDir}/vitest.config.mjs`)
      }
      seen.add(relative)
      workspaceDiscovered.add(relative)
    }
  }

  const rootConfigSource = fs.existsSync(rootConfigPath) ? fs.readFileSync(rootConfigPath, 'utf8') : ''
  const conditionalSmokes = new Set(
    CONDITIONAL_ENV_SMOKE_FILES.filter((file) => rootConfigSource.includes(file)),
  )

  for (const relative of allTestFiles) {
    const inRoot = appByFile.has(relative)
    const inWorkspace = workspaceDiscovered.has(relative)
    const inExtensionRunner = STANDALONE_EXTENSION_TEST_PATTERN.test(relative)
    const inConditionalSmoke = conditionalSmokes.has(relative)
    const ownerCount = Number(inRoot) + Number(inWorkspace) + Number(inExtensionRunner) + Number(inConditionalSmoke)
    if (ownerCount === 0) {
      errors.push(`${relative} is not collected by any configured test runner (vitest.config.mjs, workspace vitest config, or extension test runner)`)
    } else if (ownerCount > 1) {
      errors.push(`${relative} is owned by multiple test runners`)
    }
  }

  for (const [relative, projects] of appByFile.entries()) {
    if (!allTestFileSet.has(relative)) continue
    const project = projects[0]
    if (
      project === 'integration'
      && /\.(?:ts|tsx)$/u.test(relative)
      && !/\.integration\.test\.(?:ts|tsx)$/u.test(relative)
    ) {
      errors.push(`${relative} is collected by project "integration" without a *.integration.test.ts suffix; rename it or keep fast unit logic in node/jsdom`)
    }
    if (!FAST_PROJECTS.has(project)) continue
    const absolute = path.join(root, ...relative.split('/'))
    if (!fs.existsSync(absolute)) continue
    const source = fs.readFileSync(absolute, 'utf8')
    if (stripsElectronRunAsNode(source, relative)) {
      errors.push(`${relative} is collected by fast project "${project}" but strips ELECTRON_RUN_AS_NODE to spawn real Electron; move the Electron test into a *.integration.test.ts file`)
    }
  }

  for (const relative of allTestFiles) {
    const absolute = path.join(root, ...relative.split('/'))
    if (!fs.existsSync(absolute)) continue
    const source = fs.readFileSync(absolute, 'utf8')
    for (const hit of findFocusedTestCalls(source, relative)) {
      errors.push(`${relative}:${hit.line} contains focused test call ${hit.expression}() which silently skips sibling tests`)
    }
  }

  if (checkCoreProviderContracts) {
    for (const providerDir of CORE_PROVIDER_DIRECTORIES) {
      const absoluteDir = path.join(root, ...providerDir.split('/'))
      if (!fs.existsSync(absoluteDir)) continue
      const providerTests = allTestFiles.filter((file) => file.startsWith(`${providerDir}/`))
      let hasFullContract = false
      for (const file of providerTests) {
        const content = fs.readFileSync(path.join(root, ...file.split('/')), 'utf8')
        if (/\bdefineHarnessModelContractTests\s*\(/u.test(content)) {
          hasFullContract = true
        }
        if (/\bdefinePartialHarnessModelContractTests\s*\(/u.test(content)) {
          errors.push(`${file} is a core provider test and must use defineHarnessModelContractTests (not definePartialHarnessModelContractTests)`)
        }
      }
      if (!hasFullContract) {
        errors.push(`${providerDir} is missing a defineHarnessModelContractTests() registration`)
      }
    }
  }

  return {
    totalTestFiles: allTestFiles.length,
    appDiscoveredCount: appByFile.size,
    workspaceDiscoveredCount: workspaceDiscovered.size,
    errors,
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const report = checkTestDiscovery()
  if (report.errors.length > 0) {
    console.error('Test discovery and boundary check failed:')
    for (const error of report.errors) console.error(`- ${error}`)
    process.exitCode = 1
  } else {
    console.log(
      `Test discovery check passed (${report.totalTestFiles} test files; ${report.appDiscoveredCount} app + ${report.workspaceDiscoveredCount} workspace Vitest suites verified).`,
    )
  }
}
