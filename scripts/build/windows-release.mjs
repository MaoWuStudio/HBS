// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { appendFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { NtExecutable, NtExecutableResource, Resource } from 'resedit'
import { parse, stringify } from 'yaml'
import { verifyPackagedSqlite } from './ensure-electron-native.cjs'
import { readWindowsUpdateKey, verifyWindowsUpdate, windowsUpdatePayload } from '../../electron/services/config/windows-update-manifest.mts'

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const office = JSON.parse(readFileSync(new URL('../../plugins/office/runtime/collabora-lock.json', import.meta.url), 'utf8'))
const channel = manifest.version.split('-')[1]?.split('.')[0] || 'latest'
const keyFile = path.join(homedir(), '.hbs-release', 'windows-update-key.pem')
const setupRoot = fileURLToPath(new URL('../../build/installer/', import.meta.url))

// NSIS starts after resource editing and signing. Hash those final bytes, including
// the feed and native modules, and embed the inventory inside the signed installer.
async function inventoryWindowsPayload({ targetPresentableName, file }) {
  if (targetPresentableName !== 'nsis') return
  const root = path.join(path.dirname(file), 'win-unpacked')
  const installer = path.resolve(path.dirname(file), '../../build/installer')
  const lines = []
  async function add(filename, relative) {
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(filename)) hash.update(bytes)
    lines.push(hash.digest('hex') + '\t' + relative)
  }
  async function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(child)
      else if (entry.isFile()) await add(child, path.relative(root, child))
      else throw new Error('Unexpected link in Windows payload: ' + child)
    }
  }
  await visit(root)
  await add(path.join(installer, 'launcher', '鸿宝书.exe'), 'HbsUpdate.exe')
  writeFileSync(path.join(installer, 'payload.sha256'), lines.sort().join('\n') + '\n')
}

function initUpdateKey() {
  mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 })
  const { privateKey } = generateKeyPairSync('ed25519')
  writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 })
  console.log('Back up your private Windows update key securely: ' + keyFile)
}

function privateUpdateKey() {
  const secret = process.env.HBS_UPDATE_PRIVATE_KEY?.trim()
  if (!secret && (process.env.CI || !existsSync(keyFile))) {
    throw new Error('Missing HBS_UPDATE_PRIVATE_KEY. For a first local release run npm run init:windows-update-key.')
  }
  const key = createPrivateKey(secret || readFileSync(keyFile))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 update key.')
  return key
}

function publicUpdateKey() {
  const configured = process.env.HBS_UPDATE_PUBLIC_KEY?.trim()
  const key = configured ? readWindowsUpdateKey(configured) : createPublicKey(privateUpdateKey())
  return key.export({ type: 'spki', format: 'der' }).toString('base64')
}

function releaseSettings() {
  const target = process.env.HBS_RELEASE_GITHUB_REPO?.trim()
  // A repository alone retains the original Authenticode-only release contract.
  // Never select a weaker signing mode based on missing credentials.
  const mode = process.env.HBS_RELEASE_MODE?.trim() || (target ? 'signed' : 'internal')
  if (mode === 'internal' && !target) return { mode }
  if (!target || !['public', 'dual', 'signed'].includes(mode)) {
    throw new Error('Set HBS_RELEASE_GITHUB_REPO for public, dual or signed builds only. Check HBS_RELEASE_MODE.')
  }
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/iu.test(target) || /\/\.{1,2}$/u.test(target)
    || (mode === 'signed' && [process.env.GITHUB_REPOSITORY, 'MaoWuStudio/HBS']
      .some(name => name?.toLowerCase() === target.toLowerCase()))) {
    throw new Error('Invalid HBS_RELEASE_GITHUB_REPO (owner/repo). Legacy signed builds require a separate repository.')
  }
  return { mode, target, publicKey: mode === 'signed' ? undefined : publicUpdateKey() }
}

export default function windowsReleaseConfig() {
  return buildConfig(releaseSettings())
}

function buildConfig({ mode, target, publicKey }) {
  const config = structuredClone(manifest.build)
  config.artifactBuildStarted = inventoryWindowsPayload
  // Windows terminals use our ConPTY broker, never a second PTY binary.
  config.files.push('!**/node_modules/node-pty{,/**/*}')
  // A developer may keep older archives in the same folder. Ship only the locked Windows engine.
  config.win.extraResources.push({
    from: 'build/document-components', to: 'document-components', filter: [office.architectures.x64.filename],
  })
  config.directories.output = 'release/' + mode
  config.win.signExecutable = mode === 'signed' || mode === 'dual'
  if (!target) return config

  const [owner, repo] = target.split('/')
  const prerelease = channel !== 'latest'
  config.publish = [{
    provider: 'github', owner, repo, releaseType: prerelease ? 'prerelease' : 'release',
    ...(prerelease ? { channel } : {}),
  }]
  config.afterPack = ({ appOutDir }) => {
    checkNativeFiles(appOutDir, 'version')
    if (!publicKey && !prerelease) return
    // electron-builder writes app-update.yml in its system afterPack handler first.
    const filename = path.join(appOutDir, 'resources', 'app-update.yml')
    const feed = parse(readFileSync(filename, 'utf8'))
    // GitHubProvider selects the channel from the release tag and user preference.
    delete feed.channel
    if (publicKey) feed.hbsUpdatePublicKey = publicKey
    writeFileSync(filename, stringify(feed))
  }
  if (mode === 'public') {
    config.win.verifyUpdateCodeSignature = false
    return config
  }
  config.win.forceCodeSigning = true
  // Keep vendor-signed files byte-for-byte identical to their pinned distributions.
  config.win.signExts = ['!OpenConsole.exe', '!pwsh.exe', '!createdump.exe', '!esbuild.exe']
  config.afterSign = ({ appOutDir }) => checkNativeFiles(appOutDir, 'signed')
  return config
}

function verifySignatures(app, files) {
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $env:PSModulePath = "$PSHOME\\Modules"
    $app = Get-AuthenticodeSignature -LiteralPath $env:HBS_CHECK_APP
    if ($app.Status -ne 'Valid') { throw 'Invalid application signature.' }
    foreach ($file in ($env:HBS_CHECK_FILES | ConvertFrom-Json)) {
      $signature = Get-AuthenticodeSignature -LiteralPath $file
      if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $app.SignerCertificate.Thumbprint) {
        throw "Invalid or mismatched signature on $file"
      }
    }
  `], { windowsHide: true, env: { ...process.env, HBS_CHECK_FILES: JSON.stringify(files), HBS_CHECK_APP: app } })
}

// Replace the staged file so a hard link cannot modify the build cache.
function replaceStagedFile(file, bytes) {
  const temporary = file + '.hbs-' + process.pid
  writeFileSync(temporary, bytes, { flag: 'wx' })
  renameSync(temporary, file)
}

function withProductVersion(bytes, binary) {
  const pe = NtExecutable.from(bytes)
  const resources = NtExecutableResource.from(pe)
  const version = Resource.VersionInfo.fromEntries(resources.entries)[0] ?? Resource.VersionInfo.createEmpty()
  const numeric = manifest.version.split(/[-+]/u)[0] + '.0'
  version.setFileVersion(numeric, 1033)
  version.setProductVersion(numeric, 1033)
  version.setStringValues({ lang: 1033, codepage: 1200 }, {
    CompanyName: manifest.author.name, ProductName: manifest.build.productName, ProductVersion: manifest.version,
    FileDescription: binary.slice(0, -4), OriginalFilename: binary,
  })
  version.outputToResourceEntries(resources.entries)
  resources.outputResource(pe)
  return Buffer.from(pe.generate())
}

// Check the original hash before adding version resources, and the signer
// before recording final signed hashes. Upstream binaries stay byte-identical.
function checkNativeFiles(unpacked, stage = 'verify') {
  const signed = []
  const changes = []
  for (const [folder, name] of [
    ['runtime-command-broker', 'hbs-runtime-command-broker'],
    ['computer-use-sidecar', 'hbs-cu-sidecar'],
    ['bergamot-sidecar', 'hbs-bergamot-sidecar'],
  ]) {
    const directory = path.join(unpacked, 'resources', folder, 'win32-x64')
    const filename = path.join(directory, name + '.manifest.json')
    const record = JSON.parse(readFileSync(filename, 'utf8'))
    for (const item of record.artifacts ?? [record]) {
      const binary = item.fileName ?? item.executable
      if (path.basename(binary) !== binary) throw new Error('Invalid native component name.')
      const file = path.join(directory, binary)
      const bytes = readFileSync(file)
      const hash = createHash('sha256').update(bytes).digest('hex')
      const owned = binary.startsWith('hbs-') && binary.endsWith('.exe')
      if (stage === 'signed' && owned) {
        signed.push(file)
        item.sha256 = hash
      } else if (item.sha256 !== hash) {
        throw new Error('Native component checksum mismatch: ' + binary)
      } else if (stage === 'version' && owned) {
        const updated = withProductVersion(bytes, binary)
        replaceStagedFile(file, updated)
        item.sha256 = createHash('sha256').update(updated).digest('hex')
      }
    }
    changes.push([filename, record])
  }
  if (stage === 'signed') {
    signed.push(fileURLToPath(new URL('../../build/installer/HbsSetup.exe', import.meta.url)))
    signed.push(path.join(setupRoot, 'launcher', '鸿宝书.exe'))
    verifySignatures(path.join(unpacked, manifest.build.productName + '.exe'), signed)
  }
  if (stage !== 'verify') {
    for (const [file, record] of changes) replaceStagedFile(file, JSON.stringify(record, null, 2) + '\n')
  }
}

async function verifyWindowsRelease() {
  const settings = releaseSettings()
  const config = buildConfig(settings)
  const directory = config.directories.output
  const file = config.nsis.artifactName.replace('${version}', manifest.version).replace('${ext}', 'exe')
  const installer = path.join(directory, file)
  const unpacked = path.join(directory, 'win-unpacked')
  checkNativeFiles(unpacked)
  verifyPackagedSqlite(path.join(unpacked, 'resources'))
  const secretary = JSON.parse(readFileSync(path.join(unpacked, 'resources/plugins/secretary/plugin.json'), 'utf8'))
  if (secretary.name !== 'hbs.secretary') throw new Error('Invalid bundled secretary plugin manifest')
  const updateConfig = path.join(unpacked, 'resources', 'app-update.yml')
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  let size = 0
  for await (const bytes of createReadStream(installer)) {
    sha256.update(bytes)
    sha512.update(bytes)
    size += bytes.length
  }
  const blockMapBytes = readFileSync(installer + '.blockmap')
  const blockMap = JSON.parse(gunzipSync(blockMapBytes).toString('utf8'))
  const [entry] = blockMap.files
  if (!size || blockMap.files.length !== 1 || entry.offset !== 0 || entry.sizes.length !== entry.checksums.length
    || entry.sizes.reduce((total, bytes) => total + bytes, 0) !== size) {
    throw new Error('NSIS block map does not cover the installer.')
  }
  const component = office.architectures.x64
  const archive = path.join(unpacked, 'resources', 'document-components', component.filename)
  if (config.publish || existsSync(archive)) {
    const officeHash = createHash('sha256')
    for await (const bytes of createReadStream(archive)) officeHash.update(bytes)
    if (officeHash.digest('hex') !== component.sha256) throw new Error('Bundled Office component checksum mismatch.')
  }
  if (config.publish) {
    const feed = parse(readFileSync(updateConfig, 'utf8'))
    const expected = config.publish[0]
    const { publicKey } = settings
    const validPublisher = Array.isArray(feed.publisherName) && feed.publisherName.length
      && feed.publisherName.every(name => typeof name === 'string' && name.trim())
    if (feed.provider !== expected.provider || feed.owner !== expected.owner || feed.repo !== expected.repo
      || feed.channel !== undefined || feed.hbsUpdatePublicKey !== publicKey
      || (config.win.signExecutable ? !validPublisher : feed.publisherName !== undefined)) {
      throw new Error('Packaged update source or signing identity is missing or incorrect.')
    }
    const metadata = path.join(directory, channel + '.yml')
    const info = parse(readFileSync(metadata, 'utf8'))
    const hash = sha512.digest('base64')
    if (info.version !== manifest.version || info.path !== file || info.sha512 !== hash
      || !info.files?.some(item => item.url === file && item.sha512 === hash && item.size === size)) {
      throw new Error('Update metadata does not match this installer.')
    }
    if (config.win.signExecutable) verifySignatures(path.join(unpacked, config.productName + '.exe'), [installer])
    if (publicKey) {
      info.hbsSignature = sign(null, windowsUpdatePayload(info), privateUpdateKey()).toString('base64')
      const contents = stringify(info)
      verifyWindowsUpdate(parse(contents), readWindowsUpdateKey(publicKey))
      writeFileSync(metadata, contents)
    }
  } else if (existsSync(updateConfig)) {
    throw new Error('Unexpected update source in internal build.')
  }
  const installerHash = sha256.digest('hex')
  const checksum = installerHash + '  ' + file + '\n'
  writeFileSync(installer + '.sha256', checksum)
  if (config.publish && process.env.GITHUB_OUTPUT) {
    // Bind the publishing job to the exact bytes verified here, including the final signed YAML.
    const digest = bytes => createHash('sha256').update(bytes).digest('hex')
    const metadata = channel + '.yml'
    const assets = {
      [file]: installerHash,
      [file + '.blockmap']: digest(blockMapBytes),
      [file + '.sha256']: digest(checksum),
      [metadata]: digest(readFileSync(path.join(directory, metadata))),
    }
    appendFileSync(process.env.GITHUB_OUTPUT, 'assets=' + JSON.stringify(assets) + '\n')
  }
  console.log(checksum.trim())
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--verify') await verifyWindowsRelease()
  if (process.argv[2] === '--init-key') initUpdateKey()
  if (process.argv[2] === '--public-key') console.log(publicUpdateKey())
}
