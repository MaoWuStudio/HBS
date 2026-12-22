// SPDX-License-Identifier: MPL-2.0
// Exercise real Windows installer, staging, cache and launcher binaries with a
// tiny payload. No HBS registration, user profile or desktop shortcut is used.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import windowsReleaseConfig from '../build/windows-release.mjs'
import { windowsVersionInstallation } from '../../electron/services/config/windows-version-update.ts'

if (process.platform !== 'win32') throw new Error('Windows is required.')
const require = createRequire(import.meta.url)
const { build, Platform, Arch } = require('electron-builder')
const { compileInstaller, compileLauncher } = require('../build/build-windows-installer.cjs')
const parent = path.resolve('.tmp/test-artifacts')
fs.mkdirSync(parent, { recursive: true })
const project = fs.mkdtempSync(path.join(parent, 'version-update-'))
const home = path.join(project, '安装 测试')
const launcher = path.join(home, '鸿宝书.exe')
const setup = path.join(project, 'build/installer')
const output = path.join(project, 'release/internal')
const payload = path.join(output, 'win-unpacked')
const local = path.join(project, 'local')
const pointer = () => JSON.parse(fs.readFileSync(path.join(home, 'current.json'), 'utf8'))
const slot = id => path.join(home, 'versions', id)
const digest = (file, algorithm = 'sha256') => createHash(algorithm).update(fs.readFileSync(file))
const run = (file, args) => execFileSync(file, args, { windowsHide: true, cwd: home })
const cache = path.join(local, 'hongbaoshu-workbench-updater')
const receipt = path.join(project, 'arguments.txt')
const userDataDir = path.join(project, '独立 profile')
const profile = path.join(userDataDir, '.config')
const database = path.join(profile, 'workbench.db')
const appId = 'org.example.hbs.' + randomUUID()
Object.assign(process.env, {
  HBS_RELEASE_MODE: 'internal', HBS_RELEASE_GITHUB_REPO: '', HBS_FIXTURE_ROOT: home,
  HBS_FIXTURE_RECEIPT: receipt, LOCALAPPDATA: local, CSC_IDENTITY_AUTO_DISCOVERY: 'false',
})
const config = windowsReleaseConfig()

async function expectLaunch(args) {
  for (let n = 0; n < 200 && !fs.existsSync(receipt); n++) await delay(50)
  assert.deepEqual(fs.readFileSync(receipt, 'utf8').trim().split(/\r?\n/u), args)
  fs.unlinkSync(receipt)
}

async function pack(version) {
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({
    name: 'hbs-update-smoke', version, description: 'HBS update fixture', author: 'Test', main: 'index.js',
  }))
  fs.writeFileSync(path.join(payload, 'resources/app.asar'), randomBytes(110000))
  fs.writeFileSync(path.join(payload, 'resources/fixture.mp4'), randomBytes(1024))
  await build({
    projectDir: project, prepackaged: payload, targets: Platform.WINDOWS.createTarget('nsis', Arch.x64), publish: 'never',
    config: {
      appId, productName: config.productName, directories: { output }, electronVersion: require('electron/package.json').version,
      artifactBuildStarted: config.artifactBuildStarted, win: { signExecutable: false, icon: path.resolve('public/icon.ico') },
      nsis: { ...config.nsis, include: 'fixture.nsh' },
    },
  })
  const file = path.join(output, 'HongBaoShu-Setup-' + version + '.exe')
  assert.ok(fs.statSync(file + '.blockmap').size > 0)
  return file
}

async function smoke() {
  for (const dir of [home, profile, path.join(cache, 'pending'), path.join(payload, 'resources')]) fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(database)
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('kept')")
  db.close()
  const original = digest(database).digest('hex')
  fs.writeFileSync(launcher, 'flat')
  fs.writeFileSync(path.join(home, 'Uninstall 鸿宝书.exe'), 'never execute')
  fs.writeFileSync(path.join(home, 'unknown.txt'), 'keep')
  compileLauncher(path.join(setup, 'launcher/鸿宝书.exe'))
  compileInstaller(path.join(setup, 'HbsSetup.exe'))
  // Substitute only the fixture's registered directory for the HKCU lookup.
  const include = fs.readFileSync('scripts/build/windows-installer.nsh', 'utf8')
  fs.writeFileSync(path.join(project, 'fixture.nsh'), include.replaceAll('!insertmacro setInstallModePerUser',
    '!insertmacro setInstallModePerUser\n  ReadEnvStr $INSTDIR HBS_FIXTURE_ROOT\n  StrCpy $perUserInstallationFolder $INSTDIR'))
  const stub = path.join(project, 'Fixture.cs')
  fs.writeFileSync(stub, 'using System.IO; class Fixture { static void Main(string[] args) { string f = System.Environment.GetEnvironmentVariable("HBS_FIXTURE_RECEIPT"); File.WriteAllLines(f + ".tmp", args); File.Move(f + ".tmp", f); } }')
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework/v4.0.30319/csc.exe'),
    ['/nologo', '/target:winexe', '/out:' + path.join(payload, '鸿宝书.exe'), stub], { windowsHide: true })

  run(await pack('2.0.0'), ['/S', '--updated'])
  const first = pointer().current
  assert.equal(fs.readFileSync(path.join(home, 'legacy-' + first + '.exe'), 'utf8'), 'flat')
  const launcherHash = digest(launcher).digest('hex')
  const installed = windowsVersionInstallation(path.join(slot(first), '鸿宝书.exe'))
  assert.equal(installed.launcher, launcher)
  const next = await pack('2.0.1')
  const pending = path.join(cache, 'pending', path.basename(next))
  fs.copyFileSync(next, pending)
  const files = [{ size: fs.statSync(next).size, sha512: digest(next, 'sha512').digest('base64') }]
  const event = { version: '2.0.1', downloadedFile: pending, files }
  await assert.rejects(installed.prepare({ ...event, files: [{ ...files[0], sha512: 'changed' }] }))
  const worker = path.join(slot(first), 'HbsUpdate.exe')
  const stage = async () => {
    const before = new Set(fs.readdirSync(path.join(home, 'versions')))
    const ready = await installed.prepare(event)
    await ready.verify()
    assert.equal(pointer().current, first)
    const id = fs.readdirSync(path.join(home, 'versions')).find(name => !before.has(name))
    const hash = digest(path.join(slot(id), '.hbs-files')).digest('hex')
    return { id, ready, activate: (...options) => run(worker, ['activate', id, '2147483647', hash, pending, ...options]) }
  }
  const broken = await stage()
  fs.appendFileSync(path.join(slot(broken.id), 'resources/app.asar'), 'changed')
  await assert.rejects(broken.ready.verify())
  assert.throws(() => broken.activate('restart', userDataDir))
  await expectLaunch(['--hbs-update-failed', '--user-data-dir=' + userDataDir])
  assert.equal(pointer().current, first)
  const valid = await stage()
  valid.activate('quit')
  assert.deepEqual(pointer(), { current: valid.id, previous: first })
  assert.throws(() => broken.activate('quit'))
  assert.equal(digest(launcher).digest('hex'), launcherHash)
  assert.equal(digest(path.join(slot(valid.id), 'resources/fixture.mp4')).digest('hex'),
    digest(path.join(payload, 'resources/fixture.mp4')).digest('hex'))
  assert.equal(digest(path.join(cache, 'installer.exe'), 'sha512').digest('base64'), files[0].sha512)
  const argv = ['--', 'D:\\含 空格\\文档.md', 'hongbaoshu://test/?q=one&x=2']
  run(launcher, argv)
  await expectLaunch(argv)
  const modified = path.join(slot(broken.id), 'resources/app.asar')
  fs.utimesSync(path.join(slot(broken.id), '.hbs-files'), new Date(0), new Date(0))
  run(path.join(slot(valid.id), 'HbsUpdate.exe'), ['confirm', String(process.pid)])
  assert.ok(fs.existsSync(modified))
  assert.ok(!fs.existsSync(path.join(slot(broken.id), '鸿宝书.exe')))
  assert.ok(fs.existsSync(path.join(slot(first), '鸿宝书.exe')))
  // Launch the detached worker through the real Main adapter from a short-lived
  // parent. Holding that process open must keep the previous pointer in place.
  const last = await pack('2.0.2')
  const lastPending = path.join(cache, 'pending', path.basename(last))
  fs.copyFileSync(last, lastPending)
  const candidate = {
    version: '2.0.2', downloadedFile: lastPending,
    files: [{ size: fs.statSync(last).size, sha512: digest(last, 'sha512').digest('base64') }],
  }
  const adapter = pathToFileURL(path.resolve('electron/services/config/windows-version-update.ts')).href
  run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import { setTimeout as delay } from 'node:timers/promises'
    const { windowsVersionInstallation } = await import(process.argv[1])
    const app = windowsVersionInstallation(process.argv[2])
    const prepared = await app.prepare(JSON.parse(process.argv[3]), process.argv[5])
    await prepared.verify()
    assert.ok(prepared.activate(true))
    await delay(500)
    assert.equal(JSON.parse(fs.readFileSync('current.json', 'utf8')).current, process.argv[4])
  `, adapter, path.join(slot(valid.id), '鸿宝书.exe'), JSON.stringify(candidate), valid.id, userDataDir])
  await expectLaunch(['--updated', '--user-data-dir=' + userDataDir])
  assert.equal(pointer().previous, valid.id)
  assert.notEqual(pointer().current, valid.id)
  assert.ok(fs.existsSync(path.join(slot(valid.id), '鸿宝书.exe')))
  assert.equal(fs.readFileSync(path.join(home, 'unknown.txt'), 'utf8'), 'keep')
  assert.equal(digest(database).digest('hex'), original)
  console.log('Windows update smoke passed: flat migration, isolated staging, integrity failure, switch, launcher, cache and profile.')
}

try {
  await smoke()
} finally {
  if (path.dirname(project) === parent && fs.realpathSync.native(project) === project) {
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 })
  }
}
