// SPDX-License-Identifier: MPL-2.0
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const os = require('node:os')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '../..')
const project = path.join(root, 'native/bergamot-sidecar')
const vendor = path.join(root, 'build/native-vendor/bergamot-src')
const sources = require('../../native/bergamot-sidecar/sources.json')
const bundleVersion = '1.0.0'
const executable = 'hbs-bergamot-sidecar.exe'
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const fileHash = filename => hash(fs.readFileSync(filename))
const json = filename => JSON.parse(fs.readFileSync(filename, 'utf8'))

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { windowsHide: true, encoding: 'utf8', stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(file + ' exited with code ' + result.status)
  return result.stdout?.trim()
}

function writeJson(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true })
  const staged = filename + '.' + crypto.randomUUID() + '.tmp'
  fs.writeFileSync(staged, JSON.stringify(value, null, 2) + '\n')
  fs.renameSync(staged, filename)
}

function firstFile(candidates) { return candidates.find(p => p && fs.existsSync(p)) }
function onPath(name, env = process.env) {
  return firstFile((env.Path ?? env.PATH ?? '').split(path.delimiter).map(dir => path.join(dir, name)))
}

function parseCmakeVersion(cmakePath) {
  const result = spawnSync(cmakePath, ['--version'], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null
  const match = result.stdout.match(/cmake version\s+(\d+)\.(\d+)/i)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]) }
}

function selectCmake(candidates) {
  const existing = []
  const seen = new Set()
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue
    const key = path.win32.normalize(candidate).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    existing.push(candidate)
  }
  const supported = existing.find(candidate => {
    const version = parseCmakeVersion(candidate)
    return version && (version.major > 3 || (version.major === 3 && version.minor >= 20))
  })
  return supported ?? existing[0]
}

function toolchain(arch) {
  const finder = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe')
  const rawInstallations = fs.existsSync(finder)
    ? run(finder, ['-products', '*', '-all', '-sort', '-property', 'installationPath'], { stdio: 'pipe' }).split(/\r?\n/).filter(Boolean)
    : []
  for (const programFiles of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
    for (const edition of ['BuildTools', 'Community', 'Professional', 'Enterprise']) {
      const candidate = path.join(programFiles, 'Microsoft Visual Studio/2022', edition)
      if (fs.existsSync(candidate)) rawInstallations.push(candidate)
    }
  }
  const installations = []
  const seenInstallations = new Set()
  for (const dir of rawInstallations) {
    const key = path.win32.normalize(dir).toLowerCase()
    if (seenInstallations.has(key)) continue
    seenInstallations.add(key)
    installations.push(dir)
  }
  const scripts = arch === 'arm64'
    ? process.arch === 'arm64' ? ['vcvarsarm64.bat', 'vcvarsamd64_arm64.bat'] : ['vcvarsamd64_arm64.bat', 'vcvarsarm64.bat']
    : ['vcvars64.bat']
  const vcvars = firstFile(installations.flatMap(dir => scripts.map(script => path.join(dir, 'VC/Auxiliary/Build', script))))
  const env = { ...process.env }
  if (vcvars) {
    const values = run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '""' + vcvars + '" >nul && set"'], { stdio: 'pipe', windowsVerbatimArguments: true })
    for (const line of values.split(/\r?\n/)) {
      const i = line.indexOf('=')
      if (i > 0) env[line.slice(0, i)] = line.slice(i + 1)
    }
  }
  const bundled = name => installations.map(dir => path.join(dir, 'Common7/IDE/CommonExtensions/Microsoft/CMake', name))
  const cmake = selectCmake([...bundled('CMake/bin/cmake.exe'), onPath('cmake.exe', env)])
  const ninja = firstFile([...bundled('Ninja/ninja.exe'), onPath('ninja.exe', env)])
  const compilerHosts = process.arch === 'arm64' ? ['ARM64', 'x64', ''] : ['x64', '']
  const llvm = installations.flatMap(dir => compilerHosts.map(host => path.join(dir, 'VC/Tools/Llvm', host, 'bin/clang-cl.exe')))
  const compiler = firstFile([onPath('clang-cl.exe', env), ...llvm, path.join(process.env.ProgramFiles, 'LLVM/bin/clang-cl.exe'), onPath('cl.exe', env)])
  if (!compiler || !cmake || !ninja) throw new Error('Visual Studio C++ tools, CMake and Ninja are required')
  return { env, cmake, ninja, compiler }
}

function prepareSources(arch) {
  fs.mkdirSync(vendor, { recursive: true })
  const stamp = path.join(vendor, 'source-state.json')
  const dependencies = sources.filter(source => !source.arch || source.arch === arch)
  const patches = arch === 'arm64' ? ['windows.patch', 'arm64.patch'] : ['windows.patch']
  const revision = hash(JSON.stringify(dependencies) + patches.map(name => fileHash(path.join(project,name))).join(':'))
  try { if (json(stamp).revision === revision) return } catch { /* Rehydrate from the verified archives. */ }
  for (const cleanDir of ['inference', 'pcre2', 'json']) {
    fs.rmSync(path.join(vendor, cleanDir), { recursive: true, force: true })
  }
  for (const source of dependencies) {
    const name = source.repo.split('/')[1]
    const archive = path.join(vendor, name + '-' + (/^[0-9a-f]{40}$/.test(source.ref) ? source.ref.slice(0,8) : source.ref) + '.tar.gz')
    if (!fs.existsSync(archive) || fileHash(archive) !== source.sha256) {
      const stage = archive + '.' + crypto.randomUUID() + '.tmp'
      try {
        run('curl.exe', ['--fail', '--location', '--retry', '3', '--silent', '--show-error', '--output', stage, 'https://codeload.github.com/' + source.repo + '/tar.gz/' + source.ref])
        if (fileHash(stage) !== source.sha256) throw new Error('SHA-256 mismatch for ' + source.repo)
        fs.renameSync(stage, archive)
      } finally { fs.rmSync(stage, { force: true }) }
    }
    const dest = path.join(vendor, source.dir)
    fs.mkdirSync(dest, { recursive: true })
    const prefix = name + '-' + source.ref.replace(/^v(?=\d)/,'')
    run('tar.exe', ['-xf', archive, '-C', dest, '--strip-components', source.subdir ? '2' : '1', '--exclude', '*/python', ...(source.subdir ? [prefix + '/' + source.subdir] : [])])
  }
  for (const patch of patches) run('git.exe', ['apply', '--whitespace=nowarn', '--directory=build/native-vendor/bergamot-src', path.join(project, patch)], { cwd: root })
  writeJson(stamp, { revision })
}

function computeBergamotSidecarSourceFingerprint() {
  return hash([fileHash(__filename), ...fs.readdirSync(project).sort().map(name => fileHash(path.join(project, name)))].join(':'))
}

function prepareBergamotSidecar(arch = process.arch) {
  if (process.platform !== 'win32') return
  const machine = { x64: 0x8664, arm64: 0xaa64 }[arch]
  if (!machine) throw new Error('Unsupported Bergamot architecture ' + arch)
  const dest = path.join(root, 'build/bergamot-sidecar/win32-' + arch)
  const binary = path.join(dest, executable)
  const manifest = path.join(dest, 'hbs-bergamot-sidecar.manifest.json')
  const state = path.join(root, 'build/native-runtime/win32-' + arch, 'bergamot-sidecar-state.json')
  const fingerprint = computeBergamotSidecarSourceFingerprint()
  const verify = expectedHash => {
    const bytes = fs.readFileSync(binary)
    const binaryHash = hash(bytes)
    if (expectedHash !== undefined && binaryHash !== expectedHash) throw new Error('Invalid cached Bergamot SHA-256')
    const pe = bytes.readUInt32LE(0x3c)
    if (bytes.toString('ascii', 0, 2) !== 'MZ' || bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== machine) throw new Error('Invalid Bergamot PE machine')
    const canExecute = arch === process.arch || (process.arch === 'arm64' && arch === 'x64')
    const probe = canExecute
      ? JSON.parse(run(binary, ['--contract-version'], { stdio: 'pipe' }))
      : { schemaVersion: 1, bundleVersion }
    if (probe.schemaVersion !== 1 || probe.bundleVersion !== bundleVersion) throw new Error('Invalid Bergamot protocol version')
    return { ...probe, arch, peMachine: machine, executable, sha256: binaryHash }
  }
  try {
    const cache = json(state)
    const descriptor = json(manifest)
    if (cache.sourceSha256 === fingerprint && cache.manifestSha256 === fileHash(manifest) && typeof descriptor.sha256 === 'string' && JSON.stringify(verify(descriptor.sha256)) === JSON.stringify(descriptor)) {
      console.log('[bergamot-sidecar] verified cached ' + arch + ' bundle')
      return
    }
  } catch { /* A stale or incomplete bundle is rebuilt and probed below. */ }
  const { cmake, ninja, compiler, env } = toolchain(arch)
  prepareSources(arch)
  const build = path.join(vendor, 'obj-' + arch)
  const target = arch === 'arm64' && path.basename(compiler).toLowerCase() === 'clang-cl.exe'
    ? ['-DCMAKE_C_COMPILER_TARGET=aarch64-pc-windows-msvc', '-DCMAKE_CXX_COMPILER_TARGET=aarch64-pc-windows-msvc', '-DCMAKE_SYSTEM_PROCESSOR=arm64', '-DCMAKE_SYSTEM_NAME=Windows']
    : []
  const cmakePath = value => value.replaceAll('\\', '/')
  run(cmake, ['-S', project, '-B', build, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_MAKE_PROGRAM=' + cmakePath(ninja), '-DCMAKE_C_COMPILER=' + cmakePath(compiler), '-DCMAKE_CXX_COMPILER=' + cmakePath(compiler), ...target, '-DHBS_ARCH=' + arch, '-DVENDOR=' + cmakePath(vendor)], { env })
  run(cmake, ['--build', build, '--target', 'hbs-bergamot-sidecar', '--parallel', String(Math.max(1, Math.min(os.availableParallelism(), Math.floor(os.freemem() / 1.2e9))))], { env })
  fs.mkdirSync(dest, { recursive: true })
  fs.copyFileSync(path.join(build, executable), binary)
  writeJson(manifest, verify())
  writeJson(state, { sourceSha256: fingerprint, manifestSha256: fileHash(manifest) })
  console.log('[bergamot-sidecar] built and verified ' + arch + ' bundle')
}

module.exports = { computeBergamotSidecarSourceFingerprint, prepareBergamotSidecar }
if (require.main === module) prepareBergamotSidecar()
