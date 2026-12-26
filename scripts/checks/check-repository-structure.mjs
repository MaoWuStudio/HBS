// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { repositoryPolicy } from './repository-policy.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const sourceExtensions = new Set(repositoryPolicy.sourceExtensions)
const nodeBuiltins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]))
const errors = []
const coreManifest = JSON.parse(fs.readFileSync(
  path.join(repoRoot, 'packages/harness-core/package.json'),
  'utf8',
))
const coreRuntimeDependencies = new Set(Object.keys({
  ...coreManifest.dependencies,
  ...coreManifest.peerDependencies,
  ...coreManifest.optionalDependencies,
}))
const coreTestDependencies = new Set([
  ...coreRuntimeDependencies,
  ...Object.keys(coreManifest.devDependencies ?? {}),
])

const toRepoPath = (candidate) => path.relative(repoRoot, candidate).replaceAll('\\', '/')

function walkFiles(root) {
  if (!fs.existsSync(root)) return []
  const files = []
  const pending = [root]
  while (pending.length > 0) {
    const current = pending.pop()
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const candidate = path.join(current, entry.name)
      if (entry.isDirectory()) pending.push(candidate)
      else files.push(candidate)
    }
  }
  return files
}

function checkSourceTextIntegrity(relativeRoots) {
  for (const relativeRoot of relativeRoots) {
    for (const file of walkFiles(path.join(repoRoot, relativeRoot))) {
      if (!sourceExtensions.has(path.extname(file))) continue
      const relative = toRepoPath(file)
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))
      } catch {
        errors.push(`${relative} is not valid UTF-8`)
      }
    }
  }
}

function isTypeOnlyDeclaration(node) {
  const isImport = ts.isImportDeclaration(node)
  const clause = isImport ? node.importClause : node
  if (clause?.isTypeOnly) return true
  if (isImport && clause?.name) return false
  const bindings = isImport ? clause?.namedBindings : node.exportClause
  if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) return false
  // Empty bindings still load the module for side effects.
  return bindings.elements.length > 0 && bindings.elements.every(name => name.isTypeOnly)
}

function importSpecifiers(source, fileName) {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest)
  const specifiers = []
  const add = (node, typeOnly = false) => {
    if (node && ts.isStringLiteralLike(node)) specifiers.push({ specifier: node.text, typeOnly })
  }
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier, isTypeOnlyDeclaration(node))
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly)
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, true)
    } else if (ts.isCallExpression(node) && (
      node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require')
      || (ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'module'
        && node.expression.name.text === 'require')
    )) {
      add(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return specifiers
}

function resolvedRepoImport(importer, specifier) {
  if (specifier.startsWith('@/')) return path.posix.normalize(`src/${specifier.slice(2)}`)
  if (specifier.startsWith('@shared/')) return path.posix.normalize(`shared/${specifier.slice('@shared/'.length)}`)
  if (!specifier.startsWith('.')) return null
  const resolved = path.resolve(path.dirname(importer), specifier)
  return toRepoPath(resolved)
}

const knownTestOnlyHelperPaths = new Set([
  'electron/services/providers/testing/fetch-loopback-server',
])

function stripSourceExtension(normalized) {
  return normalized.replace(/\.(?:[cm]?[jt]sx?)$/u, '')
}

function isTestOnlyRepoPath(resolved) {
  if (!resolved) return false
  const normalized = resolved.replaceAll('\\', '/').replace(/\/+$/u, '')
  const segments = normalized.split('/')
  const base = segments[segments.length - 1] ?? ''
  const isPackageTestSupport = segments[0] === 'packages'
    && segments.length >= 4
    && segments[2] === 'test'
    && segments[3] === 'support'
  return segments.includes('test-support')
    || isPackageTestSupport
    || knownTestOnlyHelperPaths.has(stripSourceExtension(normalized))
    || /\.(?:fixture|test-support)(?:\.[^./]+)?$/u.test(base)
}

function isTestOnlyImporterPath(importer) {
  const normalized = importer.replaceAll('\\', '/').replace(/\/+$/u, '')
  const baseName = path.posix.basename(normalized)
  return isTestOnlyRepoPath(normalized)
    || normalized.startsWith('packages/ai/test/')
    || normalized.startsWith('packages/harness-core/test/')
    || /^plugins\/[^/]+\/test\//u.test(normalized)
    || /^extensions\/[^/]+\/(?:runtime\/packages\/[^/]+\/|ui\/)?test\//u.test(normalized)
    || /\.(?:test|spec|smoke)\./u.test(baseName)
    || /-smoke\.[^.]+$/u.test(baseName)
}

function checkOptionalPluginImport(importer, specifier, resolved, visited) {
  const pluginImplementation = /^(?:plugins|extensions)\//u.test(resolved ?? specifier)
  const rendererDependency = importer.startsWith('src/')
    && /^(?:@playwright\/mcp|playwright|playwright-core|@xterm\/xterm|@xterm\/addon-fit)(?:\/|$)/u.test(specifier)
  if (pluginImplementation || rendererDependency) {
    errors.push(importer + ' must not import optional plugin implementation ' + specifier)
    return
  }
  // Test helpers normally have no production consumers. If runtime imports one,
  // apply the same plugin boundary to that dependency chain.
  if (!isTestOnlyRepoPath(resolved)) return
  const file = ts.resolveModuleName(path.join(repoRoot, resolved), path.join(repoRoot, importer),
    { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true }, ts.sys).resolvedModule?.resolvedFileName
  if (!file || visited?.has(file)) return
  visited ??= new Set()
  visited.add(file)
  for (const { specifier: dependency } of importSpecifiers(fs.readFileSync(file, 'utf8'), file)) {
    checkOptionalPluginImport(importer, dependency, resolvedRepoImport(file, dependency), visited)
  }
}

function checkImportBoundaries() {
  for (const root of repositoryPolicy.checkedSourceRoots) {
    for (const file of walkFiles(path.join(repoRoot, root))) {
      if (!sourceExtensions.has(path.extname(file))) continue
      const importer = toRepoPath(file)
      const isTestOnlyImporter = isTestOnlyImporterPath(importer)
      const runtimeSource = /^(?:src|electron)\//u.test(importer) && !isTestOnlyImporter
      const source = fs.readFileSync(file, 'utf8')
      for (const { specifier, typeOnly } of importSpecifiers(source, file)) {
        const resolved = resolvedRepoImport(file, specifier)

        if (runtimeSource && !typeOnly && resolved) {
          if ((importer.startsWith('electron/services/harness/') || importer.startsWith('electron/services/routing/'))
            && (resolved === 'electron/services/chat' || resolved.startsWith('electron/services/chat/'))) {
            errors.push(`${importer} must not load Chat dispatch at runtime via ${specifier}. Use a session service or inject the Host operation.`)
          }
          if (importer.startsWith('electron/services/providers/')
            && (resolved === 'electron/services/ai' || resolved.startsWith('electron/services/ai/'))) {
            errors.push(`${importer} must not load AI orchestration at runtime via ${specifier}. Keep provider capabilities below the manager.`)
          }
        }

        if (runtimeSource) checkOptionalPluginImport(importer, specifier, resolved)
        if (!isTestOnlyImporter && isTestOnlyRepoPath(resolved)) {
          errors.push(`${importer} is production source and must not import test-only helper ${specifier}`)
        }

        if (importer.startsWith('packages/ai/src/')
          && !resolved?.startsWith('packages/ai/src/')
          && !resolved?.startsWith('shared/')) {
          errors.push(`${importer} is a portable model protocol and must not import ${specifier}`)
        }

        if (importer.startsWith('packages/harness-core/')) {
          const escapesCore = resolved !== null
            && !resolved.startsWith('packages/harness-core/')
          const bareCoreImport = !specifier.startsWith('.')
            && !specifier.startsWith('/')
            && !specifier.startsWith('packages/harness-core/')
          const packageName = specifier.startsWith('@')
            ? specifier.split('/').slice(0, 2).join('/')
            : specifier.split('/')[0]
          const forbiddenCorePackage = packageName === 'electron'
            || packageName === 'react'
            || packageName === 'react-dom'
            || packageName === 'hongbaoshu-workbench'
            || specifier.startsWith('node:')
            || nodeBuiltins.has(specifier)
          const dependencies = importer.startsWith('packages/harness-core/test/')
            ? coreTestDependencies
            : coreRuntimeDependencies
          if (
            escapesCore
            || forbiddenCorePackage
            || (bareCoreImport && !dependencies.has(packageName))
          ) {
            errors.push(`${importer} is Harness Core-owned and must not import ${specifier}; use an injected Host port for platform capabilities, or declare a runtime-neutral package dependency`)
          }
        }

        if (importer.startsWith('src/')) {
          const forbiddenRendererRuntime = specifier === 'electron'
            || specifier.startsWith('electron/')
            || specifier.startsWith('node:')
            || nodeBuiltins.has(specifier)
          const forbiddenRendererCore = specifier === '@hongbaoshu/harness-core'
            || specifier.startsWith('@hongbaoshu/harness-core/')
            || resolved?.startsWith('packages/harness-core/')
          if (forbiddenRendererRuntime || forbiddenRendererCore) {
            errors.push(`${importer} is Renderer-owned and must not import ${specifier}; use the typed preload or frontend API`)
          }
        }

        const isFrontendApiRuntime = importer.startsWith('packages/frontend-api/src/')
          && !/\.(?:test|spec)\.[^.]+$/.test(importer)
        if (isFrontendApiRuntime) {
          const escapesFrontendApi = resolved !== null
            && !resolved.startsWith('packages/frontend-api/src/')
          const isBareDependency = resolved === null
            && !specifier.startsWith('.')
            && !specifier.startsWith('/')
          const allowedReactDependency = specifier === 'react'
            || specifier.startsWith('react/')
          if (escapesFrontendApi || (isBareDependency && !allowedReactDependency)) {
            errors.push(`${importer} is part of the public frontend contract and must not import implementation dependency ${specifier}`)
          }
        }

        const isMinimalFrontendRuntime = importer.startsWith('src/frontends/minimal/')
          && !/\.(?:test|spec)\.[^.]+$/.test(importer)
        if (isMinimalFrontendRuntime) {
          const escapesMinimalFrontend = resolved !== null
            && !resolved.startsWith('src/frontends/minimal/')
          const isBareDependency = resolved === null
            && !specifier.startsWith('.')
            && !specifier.startsWith('/')
          const allowedDependency = specifier === 'react'
            || specifier.startsWith('react/')
            || specifier === '@hongbaoshu/frontend-api/experimental'
          if (escapesMinimalFrontend || (isBareDependency && !allowedDependency)) {
            errors.push(`${importer} is an independent frontend consumer and must not import HBS implementation dependency ${specifier}`)
          }
        }

        const isDefaultFrontendRuntime = importer.startsWith('src/frontends/default/')
          && !/\.(?:test|spec)\.[^.]+$/.test(importer)
        if (
          isDefaultFrontendRuntime
          && resolved?.startsWith('src/frontends/minimal/')
        ) {
          errors.push(`${importer} is the default product frontend and must not import the minimal acceptance frontend ${specifier}`)
        }

        if (importer.startsWith('src/') && resolved?.startsWith('electron/')) {
          const isKnownPreloadTypeDebt = importer === 'src/vite-env.d.ts' && resolved === 'electron/preload'
          if (!isKnownPreloadTypeDebt) {
            errors.push(`${importer} must not import Electron implementation ${specifier}; put serializable types in shared and call the typed preload API`)
          }
        }

        if (importer.startsWith('electron/') && resolved?.startsWith('src/')) {
          errors.push(`${importer} must not import Renderer-owned module ${specifier}`)
        }

        if (importer.startsWith('shared/')) {
          const forbiddenRuntimeImport = resolved?.startsWith('src/') || resolved?.startsWith('electron/')
          const forbiddenPackage = specifier === 'electron'
            || specifier.startsWith('electron/')
            || specifier === 'react'
            || specifier.startsWith('react/')
            || specifier === 'react-dom'
            || specifier.startsWith('react-dom/')
            || nodeBuiltins.has(specifier)
          if (forbiddenRuntimeImport || forbiddenPackage) {
            errors.push(`${importer} is a process-neutral contract and must not import ${specifier}`)
          }
        }

        if (importer.startsWith('plugins/')) {
          const pluginRoot = `${importer.split('/').slice(0, 2).join('/')}/`
          const escapesAllowedPluginRoots = resolved !== null
            && !resolved.startsWith(pluginRoot)
            && !resolved.startsWith('plugins/shared/')
            && !resolved.startsWith('shared/')
          const forbiddenHostPackage = specifier === 'electron'
            || specifier.startsWith('electron/')
            || specifier === '@hongbaoshu/harness-core'
            || specifier.startsWith('@hongbaoshu/harness-core/')
            || specifier === 'hongbaoshu-workbench'
          if (escapesAllowedPluginRoots || forbiddenHostPackage) {
            errors.push(`${importer} is plugin-owned and must not import Host or Renderer implementation ${specifier}; use @hongbaoshu/frontend-api or process-neutral shared contracts`)
          }
        }

        if (importer.startsWith('extensions/')) {
          const extensionRoot = `${importer.split('/').slice(0, 2).join('/')}/`
          const escapesExtensionRoot = resolved !== null
            && !resolved.startsWith(extensionRoot)
          const forbiddenHostPackage = !isTestOnlyImporter && (
            specifier === 'electron'
            || specifier.startsWith('electron/')
            || specifier === '@hongbaoshu/harness-core'
            || specifier.startsWith('@hongbaoshu/harness-core/')
            || specifier === 'hongbaoshu-workbench'
          )
          if (escapesExtensionRoot || forbiddenHostPackage) {
            errors.push(`${importer} is a standalone extension and must not import Host or Renderer implementation ${specifier}; use @hongbaoshu/frontend-api/plugin or extension-local modules`)
          }
        }
      }
    }
  }
}

function checkProtocolMessageTransportOwnership() {
  const allowedFiles = new Set([
    'electron/preload.ts',
    'electron/main/protocol-message-emitter.ts',
  ])
  for (const file of walkFiles(path.join(repoRoot, 'electron'))) {
    if (!sourceExtensions.has(path.extname(file)) || /\.(?:test|spec)\.[^.]+$/.test(file)) continue
    const relative = toRepoPath(file)
    if (allowedFiles.has(relative)) continue
    if (/(['"`])bridge:message\1/.test(fs.readFileSync(file, 'utf8'))) {
      errors.push(`${relative} must emit bridge:message through electron/main/protocol-message-emitter.ts`)
    }
  }
}

function checkRepositoryInstructionFileNames() {
  const result = spawnSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  )
  if (result.status !== 0) {
    errors.push('Unable to enumerate repository files for instruction filename validation')
    return
  }

  const { canonicalAgentFileName } = repositoryPolicy.repositoryInstructions
  const canonicalLowerCase = canonicalAgentFileName.toLowerCase()

  for (const relative of result.stdout.split('\0').filter(Boolean)) {
    const fileName = path.posix.basename(relative.replaceAll('\\', '/'))
    if (fileName === canonicalAgentFileName) continue
    const lowerCaseFileName = fileName.toLowerCase()
    if (
      lowerCaseFileName === 'agent.md'
      || lowerCaseFileName === canonicalLowerCase
    ) {
      errors.push(`${relative.replaceAll('\\', '/')} must use the canonical repository instruction filename ${canonicalAgentFileName}`)
    }
  }
}

checkProtocolMessageTransportOwnership()
checkSourceTextIntegrity([
  ...repositoryPolicy.checkedSourceRoots,
  'scripts',
])
checkImportBoundaries()
checkRepositoryInstructionFileNames()

if (errors.length > 0) {
  console.error('Repository structure check failed:')
  for (const error of errors) console.error(`- ${error}`)
  process.exitCode = 1
} else {
  console.log('Repository structure check passed.')
}
