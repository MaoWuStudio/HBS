// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const artifactParent = path.join(repositoryRoot, '.tmp', 'test-artifacts')
const runDirectory = path.join(
  artifactParent,
  `frontend-api-package-${process.pid}-${Date.now()}`,
)
const consumerFixtureDirectory = path.join(
  repositoryRoot,
  'scripts',
  'fixtures',
  'frontend-api-consumer',
)
const consumerDirectory = path.join(runDirectory, 'consumer')
const installedPackageDirectory = path.join(
  consumerDirectory,
  'node_modules',
  '@hongbaoshu',
  'frontend-api',
)
const repositoryNodeModules = path.join(repositoryRoot, 'node_modules')
const consumerNodeModules = path.join(consumerDirectory, 'node_modules')
const typescriptCli = path.join(repositoryRoot, 'node_modules', 'typescript', 'bin', 'tsc')
const typescriptPackageDirectory = path.join(repositoryNodeModules, 'typescript')

function assertOwnedRunDirectory() {
  const relative = path.relative(artifactParent, runDirectory)
  assert.ok(relative, 'The frontend API smoke run directory must not be the artifact root.')
  assert.equal(
    path.dirname(relative),
    '.',
    'The frontend API smoke run directory must be a direct child of the artifact root.',
  )
  assert.ok(
    !path.isAbsolute(relative) && !relative.startsWith('..'),
    'The frontend API smoke run directory escaped the artifact root.',
  )
  assert.match(
    path.basename(relative),
    /^frontend-api-package-\d+-\d+$/,
    'The frontend API smoke run directory has an unexpected name.',
  )
}

function run(command, args, cwd, extraEnvironment = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...extraEnvironment,
    },
    maxBuffer: 16 * 1024 * 1024,
    stdio: 'pipe',
    windowsHide: true,
  })
  if (result.status !== 0 || result.error) {
    const output = [result.error?.message, result.stdout, result.stderr]
      .filter(Boolean)
      .join('\n')
      .trim()
    throw new Error(`${command} ${args.join(' ')} failed.\n${output}`)
  }
  return result.stdout.trim()
}

function resolveNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const npmCli = candidates.find((candidate) => candidate && existsSync(candidate))
  assert.ok(npmCli, 'npm CLI was not found. Run this smoke through an npm script.')
  return npmCli
}

function runNpm(args, cwd) {
  return run(process.execPath, [resolveNpmCli(), ...args], cwd, {
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
  })
}

function assertSafeArchiveEntries(entries) {
  assert.ok(entries.length > 0, 'The frontend API package archive was empty.')
  for (const entry of entries) {
    assert.ok(
      entry === 'package/' || entry.startsWith('package/'),
      `Unexpected path in the frontend API package archive: ${entry}`,
    )
    const segments = entry.split('/')
    assert.ok(
      !segments.includes('..') && !segments.includes('.'),
      `Unsafe path in the frontend API package archive: ${entry}`,
    )
  }
}

function isInsideDirectory(rootDirectory, candidatePath) {
  const relative = path.relative(rootDirectory, candidatePath)
  return relative === '' || (
    !path.isAbsolute(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
  )
}

function packageDirectoryAt(nodeModulesDirectory, packageName) {
  const segments = packageName.split('/')
  assert.ok(
    (segments.length === 1 && segments[0])
      || (segments.length === 2 && segments[0]?.startsWith('@') && segments[1]),
    `Invalid package name in the consumer fixture: ${packageName}`,
  )
  assert.equal(
    segments.some((segment) => segment === '.' || segment === '..' || !segment),
    false,
    `Unsafe package name in the consumer fixture: ${packageName}`,
  )
  return path.join(nodeModulesDirectory, ...segments)
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function copyControlledConsumerPackages(consumerManifest) {
  const requestedPackages = {
    ...(consumerManifest.dependencies ?? {}),
    ...(consumerManifest.devDependencies ?? {}),
  }
  assert.equal(
    requestedPackages['@hongbaoshu/frontend-api'],
    '*',
    'The consumer fixture must accept the tarball version under test.',
  )
  delete requestedPackages['@hongbaoshu/frontend-api']

  const queue = Object.keys(requestedPackages)
  const copied = new Set()
  const requiredPeers = []
  while (queue.length > 0) {
    const packageName = queue.shift()
    if (!packageName || copied.has(packageName)) continue
    const sourceDirectory = packageDirectoryAt(repositoryNodeModules, packageName)
    assert.ok(
      existsSync(path.join(sourceDirectory, 'package.json')),
      `Controlled consumer package ${packageName} is missing from the repository install.`,
    )
    const targetDirectory = packageDirectoryAt(consumerNodeModules, packageName)
    mkdirSync(path.dirname(targetDirectory), { recursive: true })
    cpSync(sourceDirectory, targetDirectory, {
      recursive: true,
      dereference: true,
      filter(sourcePath) {
        const relative = path.relative(sourceDirectory, sourcePath)
        return relative === '' || relative.split(path.sep)[0] !== 'node_modules'
      },
    })
    copied.add(packageName)

    const manifest = readJson(path.join(sourceDirectory, 'package.json'))
    assert.equal(manifest.name, packageName, `Controlled package identity mismatch for ${packageName}.`)
    for (const dependencyName of Object.keys(manifest.dependencies ?? {})) {
      queue.push(dependencyName)
    }
    for (const optionalDependencyName of Object.keys(manifest.optionalDependencies ?? {})) {
      if (existsSync(packageDirectoryAt(repositoryNodeModules, optionalDependencyName))) {
        queue.push(optionalDependencyName)
      }
    }
    for (const peerName of Object.keys(manifest.peerDependencies ?? {})) {
      if (manifest.peerDependenciesMeta?.[peerName]?.optional !== true) {
        requiredPeers.push({ packageName, peerName })
      }
    }
  }

  for (const { packageName, peerName } of requiredPeers) {
    assert.ok(
      copied.has(peerName),
      `Controlled package ${packageName} requires undeclared peer ${peerName}.`,
    )
  }
  return copied
}

function packageModuleFiles(directory) {
  const files = []
  const visit = (currentDirectory) => {
    for (const entry of readdirSync(currentDirectory, { withFileTypes: true })) {
      const entryPath = path.join(currentDirectory, entry.name)
      assert.equal(
        entry.isSymbolicLink(),
        false,
        `The frontend API tarball contains a symbolic link: ${entryPath}`,
      )
      if (entry.isDirectory()) {
        visit(entryPath)
      } else if (entry.isFile() && /(?:\.[cm]?js|\.d\.[cm]?ts)$/u.test(entry.name)) {
        files.push(entryPath)
      }
    }
  }
  visit(directory)
  return files
}

function staticModuleReferences(filePath) {
  const sourceText = readFileSync(filePath, 'utf8')
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS,
  )
  assert.equal(
    sourceFile.parseDiagnostics.length,
    0,
    `The packed frontend API contains invalid module syntax: ${filePath}`,
  )

  const references = [
    ...sourceFile.typeReferenceDirectives.map((directive) => ({
      kind: 'type reference',
      specifier: directive.fileName,
    })),
    ...sourceFile.referencedFiles.map((reference) => ({
      kind: 'path reference',
      specifier: reference.fileName,
    })),
  ]
  const requireLiteral = (expression, kind) => {
    assert.ok(
      expression && ts.isStringLiteralLike(expression),
      `The packed frontend API contains a non-literal ${kind} in ${filePath}.`,
    )
    references.push({ kind, specifier: expression.text })
  }
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      requireLiteral(node.moduleSpecifier, 'import')
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      requireLiteral(node.moduleSpecifier, 'export')
    } else if (ts.isImportEqualsDeclaration(node)) {
      assert.ok(
        ts.isExternalModuleReference(node.moduleReference),
        `The packed frontend API contains an unsupported import assignment in ${filePath}.`,
      )
      requireLiteral(node.moduleReference.expression, 'import assignment')
    } else if (ts.isImportTypeNode(node)) {
      assert.ok(
        ts.isLiteralTypeNode(node.argument),
        `The packed frontend API contains a non-literal import type in ${filePath}.`,
      )
      requireLiteral(node.argument.literal, 'import type')
    } else if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require'
      const requireResolveCall = ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'require'
        && node.expression.name.text === 'resolve'
      const moduleRequireCall = ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'module'
        && node.expression.name.text === 'require'
      if (dynamicImport || requireCall || requireResolveCall || moduleRequireCall) {
        requireLiteral(node.arguments[0], dynamicImport ? 'dynamic import' : 'require')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return references
}

function packageNameFromSpecifier(specifier) {
  const segments = specifier.split('/')
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]
}

function assertLocalModuleReference(filePath, specifier) {
  assert.ok(
    specifier.startsWith('./') || specifier.startsWith('../'),
    `Packed frontend API path reference must be relative: ${specifier} in ${filePath}`,
  )
  assert.equal(
    /[?#]/u.test(specifier),
    false,
    `Packed frontend API local import cannot contain a query or fragment: ${specifier}`,
  )
  const resolvedPath = path.resolve(path.dirname(filePath), specifier)
  assert.ok(
    isInsideDirectory(installedPackageDirectory, resolvedPath),
    `Packed frontend API local import escapes the package: ${specifier} in ${filePath}`,
  )
  const candidates = [
    resolvedPath,
    `${resolvedPath}.js`,
    `${resolvedPath}.d.ts`,
    path.join(resolvedPath, 'index.js'),
    path.join(resolvedPath, 'index.d.ts'),
  ]
  assert.ok(
    candidates.some((candidate) => existsSync(candidate)),
    `Packed frontend API local import is missing from the tarball: ${specifier} in ${filePath}`,
  )
}

function assertPackageImportClosure(peerDependencies) {
  const allowedPeers = new Set(Object.keys(peerDependencies ?? {}))
  const moduleFiles = packageModuleFiles(path.join(installedPackageDirectory, 'dist'))
  assert.ok(moduleFiles.length > 0, 'The packed frontend API has no module artifacts to inspect.')
  for (const filePath of moduleFiles) {
    for (const reference of staticModuleReferences(filePath)) {
      if (reference.kind === 'path reference' || reference.specifier.startsWith('.')) {
        assertLocalModuleReference(filePath, reference.specifier)
        continue
      }
      const packageName = packageNameFromSpecifier(reference.specifier)
      assert.ok(
        packageName && allowedPeers.has(packageName),
        `Packed frontend API has undeclared ${reference.kind} ${reference.specifier} in ${filePath}.`,
      )
      assert.equal(
        packageName,
        'react',
        `Packed frontend API may import only the controlled React peer, not ${reference.specifier}.`,
      )
    }
  }
}

function assertTypecheckFileIsolation(typecheckOutput) {
  const files = typecheckOutput
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  assert.ok(files.length > 0, 'TypeScript did not report its frontend consumer input files.')
  for (const file of files) {
    assert.ok(path.isAbsolute(file), `Unexpected TypeScript --listFiles entry: ${file}`)
    assert.ok(
      isInsideDirectory(consumerDirectory, file)
        || isInsideDirectory(typescriptPackageDirectory, file),
      `Frontend consumer typechecking escaped to the repository install: ${file}`,
    )
  }
}

function main() {
  assertOwnedRunDirectory()
  assert.ok(
    existsSync(consumerFixtureDirectory),
    'The frontend API consumer fixture is missing.',
  )
  assert.ok(existsSync(typescriptCli), 'The repository TypeScript compiler is missing.')
  mkdirSync(consumerDirectory, { recursive: true })
  cpSync(consumerFixtureDirectory, consumerDirectory, { recursive: true })

  runNpm(['run', 'build:frontend-api'], repositoryRoot)
  runNpm([
    'pack',
    '--workspace',
    '@hongbaoshu/frontend-api',
    '--ignore-scripts',
    '--offline',
    '--pack-destination',
    runDirectory,
  ], repositoryRoot)

  const archives = readdirSync(runDirectory).filter((name) => name.endsWith('.tgz'))
  assert.equal(archives.length, 1, 'Expected exactly one frontend API package archive.')
  const archivePath = path.join(runDirectory, archives[0])
  const archiveEntries = run('tar', ['-tzf', archivePath], repositoryRoot)
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean)
  assertSafeArchiveEntries(archiveEntries)

  const requiredArchiveEntries = [
    'package/package.json',
    'package/LICENSE',
    'package/NOTICE',
    'package/dist/experimental/index.js',
    'package/dist/experimental/index.d.ts',
    'package/dist/experimental/client.js',
    'package/dist/experimental/client.d.ts',
    'package/dist/experimental/react.js',
    'package/dist/experimental/react.d.ts',
    'package/dist/plugin.js',
    'package/dist/plugin.d.ts',
    'package/schemas/hbs-plugin-extension-v1.schema.json',
  ]
  for (const entry of requiredArchiveEntries) {
    assert.ok(archiveEntries.includes(entry), `Package archive is missing ${entry}.`)
  }
  assert.equal(
    archiveEntries.some((entry) => entry.startsWith('package/src/')),
    false,
    'The package archive must not expose frontend API source files.',
  )

  mkdirSync(installedPackageDirectory, { recursive: true })
  run('tar', [
    '-xzf',
    archivePath,
    '--strip-components=1',
    '-C',
    installedPackageDirectory,
  ], repositoryRoot)

  const installedManifest = JSON.parse(readFileSync(
    path.join(installedPackageDirectory, 'package.json'),
    'utf8',
  ))
  const consumerManifest = readJson(path.join(consumerDirectory, 'package.json'))
  assert.equal(installedManifest.name, '@hongbaoshu/frontend-api')
  assert.equal(installedManifest.license, 'Apache-2.0')
  assert.equal(
    readFileSync(path.join(installedPackageDirectory, 'LICENSE'), 'utf8'),
    readFileSync(path.join(repositoryRoot, 'packages/frontend-api/LICENSE'), 'utf8'),
    'The installed public SDK must retain its complete Apache license.',
  )
  assert.deepEqual(installedManifest.exports?.['./experimental'], {
    types: './dist/experimental/index.d.ts',
    import: './dist/experimental/index.js',
  })
  assert.deepEqual(installedManifest.exports?.['./plugin'], {
    types: './dist/plugin.d.ts', import: './dist/plugin.js',
  })
  assert.equal(installedManifest.peerDependenciesMeta?.react?.optional, true)
  assert.deepEqual(
    installedManifest.dependencies ?? {},
    {},
    'The frontend API package must not rely on hidden runtime dependencies.',
  )
  assert.deepEqual(installedManifest.peerDependencies, {
    react: '>=19.0.0 <20.0.0',
  })
  assertPackageImportClosure(installedManifest.peerDependencies)
  const pluginTypecheck = run(process.execPath, [typescriptCli, '--project', 'tsconfig.plugin.json', '--listFiles'], consumerDirectory)
  assertTypecheckFileIsolation(pluginTypecheck)
  assert.equal(/[/\\](?:@types[/\\])?react[/\\]/u.test(pluginTypecheck), false, 'The plugin-only public types must not require React.')
  run(process.execPath, ['--experimental-loader', pathToFileURL(path.join(consumerDirectory, 'dependency-guard.mjs')).href, 'dist/plugin-only.js'], consumerDirectory)
  run(process.execPath, ['--input-type=module', '-e', `import { readFileSync } from 'node:fs';
    const schema = JSON.parse(readFileSync(new URL(import.meta.resolve('@hongbaoshu/frontend-api/schemas/hbs-plugin-extension-v1.schema.json')), 'utf8'));
    if (schema.properties.schemaVersion.const !== 1) throw new Error('HBS namespace schema is not usable from the package');`], consumerDirectory)
  const controlledPackages = copyControlledConsumerPackages(consumerManifest)
  assert.ok(controlledPackages.has('react'), 'The controlled React peer was not installed.')
  assert.ok(controlledPackages.has('react-dom'), 'The SSR fixture runtime was not installed.')

  const typecheckOutput = run(process.execPath, [
    typescriptCli,
    '--project',
    'tsconfig.json',
    '--listFiles',
  ], consumerDirectory)
  assertTypecheckFileIsolation(typecheckOutput)
  run(process.execPath, [
    '--experimental-loader',
    pathToFileURL(path.join(consumerDirectory, 'dependency-guard.mjs')).href,
    'dist/index.js',
  ], consumerDirectory)

  console.log('Frontend API tarball consumer smoke passed.')
}

assertOwnedRunDirectory()
try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  rmSync(runDirectory, { recursive: true, force: true })
}
