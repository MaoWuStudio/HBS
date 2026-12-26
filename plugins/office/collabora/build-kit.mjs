// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import kitOperation from './kit-operations.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const cache = path.resolve(here, '../../../build/native-vendor/office-kit')
const execute = promisify(execFile)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
// The virtual C++ layout is private to one engine revision. Change these together.
const commit = '6494cb531b8eb2076901bb04a97f9b37376150d6'
const headerHash = '02a294ae6c844aa77191a1631ed8a274f4da1589f0eacce9882dd28f87266afb'

async function kitHeader() {
  const location = path.join(cache, commit, 'COKit.hxx')
  let bytes
  try {
    bytes = await fs.readFile(location)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const response = await fetch('https://raw.githubusercontent.com/CollaboraOnline/online.mirror/' + commit + '/engine/include/COKit/COKit.hxx')
    if (!response.ok) throw new Error('Cannot download the locked COKit.hxx (' + response.status + ')')
    bytes = Buffer.from(await response.arrayBuffer())
    if (sha256(bytes) === headerHash) {
      await fs.mkdir(path.dirname(location), { recursive: true })
      await fs.writeFile(location, bytes, { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e })
    }
  }
  if (sha256(bytes) !== headerHash) throw new Error('Unexpected COKit header hash. Check ' + location)
  return bytes
}

async function compilerEnvironment() {
  if (process.env.VSCMD_ARG_TGT_ARCH === 'x64') return process.env
  const locator = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe')
  const { stdout } = await execute(locator, [
    '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property', 'installationPath', '-utf8',
  ], { windowsHide: true })
  if (!stdout.trim()) throw new Error('The Windows Office bridge requires Visual Studio x64 C++ build tools.')
  const setup = path.join(stdout.trim(), 'VC/Auxiliary/Build/vcvars64.bat')
  const vars = await execute(process.env.ComSpec, ['/d', '/s', '/c', 'call "%HBS_VCVARS%" >nul && set'], {
    windowsHide: true, windowsVerbatimArguments: true, env: { ...process.env, HBS_VCVARS: setup },
  })
  return Object.fromEntries(vars.stdout.split(/\r?\n/u).filter(line => line.indexOf('=') > 0)
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
}

export async function buildKitWorker() {
  if (process.platform !== 'win32' || process.arch !== 'x64') return undefined
  const lock = await fs.readFile(path.join(here, '../runtime/collabora-lock.json'))
  if (JSON.parse(lock).commit !== commit) throw new Error('Review the COKit ABI for the updated Collabora source.')
  const header = await kitHeader()
  const worker = path.join(here, 'kit-worker.cpp')
  const script = '(' + kitOperation.toString() + ')'
  const identity = JSON.stringify({ protocol: 1, lock: sha256(lock) })
  const code = 'constexpr char kitOperations[] = R"HBS(' + script + ')HBS";\n' +
    'constexpr char kitIdentity[] = R"HBS(' + identity + ')HBS";\n'
  const staging = await fs.mkdtemp(path.join(cache, 'compile-'))
  try {
    await fs.writeFile(path.join(staging, 'COKit.hxx'), header)
    await fs.writeFile(path.join(staging, 'operations.hxx'), code)
    const options = ['/nologo', '/std:c++20', '/utf-8', '/EHsc', '/O2', '/MD', '/W4', '/DNDEBUG',
      '/I' + staging, worker, '/link', '/out:hbs-office-kit.exe', '/Brepro']
    const { stdout, stderr } = await execute('cl.exe', options, {
      cwd: staging, env: await compilerEnvironment(), windowsHide: true,
    }).catch(error => { throw new Error('COKit bridge build failed. ' + error.stdout + error.stderr, { cause: error }) })
    if (stderr || stdout.includes('warning ')) console.warn(stdout, stderr)
    return await fs.readFile(path.join(staging, 'hbs-office-kit.exe'))
  } finally {
    if (path.dirname(staging) === cache) await fs.rm(staging, { force: true, recursive: true })
  }
}
