// SPDX-License-Identifier: MPL-2.0
// Build the native document interpreter once per target. No user Python,
// pip configuration, package index or workspace binary is used at runtime.
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { downloadArtifact } = require('./download-locked-artifact.cjs')
const fs = require('node:fs')
const path = require('node:path')
const common = require('../../plugins/office/runtime/runtime-lock.json')
const lock = require('./posix-documents.lock.json')
const root = path.resolve(__dirname, '../..')
const cache = path.join(root, 'build', 'native-vendor', 'posix-documents')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

const download = item => downloadArtifact(cache, item)

const prepareFont = `
from pathlib import Path
import sys
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
fonts = Path(sys.prefix) / "fonts"
with TTFont(fonts / "NotoSansSC.ttf", recalcTimestamp=False) as font:
    instantiateVariableFont(font, {"wght": 400}, inplace=True)
    font.save(fonts / "NotoSansSC-Regular.ttf")
`
const probe = 'import docx, openpyxl, pptx, pypdfium2, PIL, lxml.etree, xlsxwriter, pypdf, reportlab, fontTools; from Crypto.Cipher import AES'
const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PIP_CONFIG_FILE: '/dev/null' }

async function preparePosixDocuments() {
  const platform = process.platform + '-' + process.arch
  const target = lock.targets[platform]
  if (!target) throw new Error('No locked document interpreter for ' + platform)
  const wheels = common.architectures.x64.wheels.map(wheel => {
    if (wheel.filename.endsWith('-any.whl')) return wheel
    const native = target.wheels[wheel.name]
    if (native?.version !== wheel.version) throw new Error('POSIX document wheel out of sync: ' + wheel.name)
    return native
  })
  const destination = path.join(root, 'build', 'document-components', platform)
  const marker = path.join(destination, 'hbs-runtime.json')
  const identity = sha256(JSON.stringify([target.python, wheels, common.assets, prepareFont]))
  const python = path.join('bin', 'python' + lock.pythonVersion.split('.').slice(0, 2).join('.'))
  if (fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).identity === identity) {
    execFileSync(path.join(destination, python), ['-I', '-B', '-c', probe], { env })
    return
  }
  fs.mkdirSync(cache, { recursive: true })
  const archive = await download(target.python)
  const paths = await Promise.all(wheels.map(download))
  const assets = await Promise.all(common.assets.map(download))
  const staging = fs.mkdtempSync(path.join(cache, 'stage-'))
  const stage = path.join(staging, 'python')
  execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', staging], { env })
  const run = args => execFileSync(path.join(stage, python), ['-I', '-B', ...args], { cwd: stage, env, stdio: 'inherit' })
  run(['-m', 'pip', '--disable-pip-version-check', 'install', '--no-index', '--no-deps', '--no-compile', ...paths])
  for (const [index, { path: relative }] of common.assets.entries()) {
    const file = path.resolve(stage, relative)
    if (!file.startsWith(stage + path.sep)) throw new Error('Document asset outside staging directory')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.copyFileSync(assets[index], file)
  }
  run(['-c', prepareFont])
  run(['-c', probe])
  fs.writeFileSync(path.join(stage, 'hbs-runtime.json'), JSON.stringify({
    identity, platform, pythonVersion: lock.pythonVersion, python: target.python, wheels, assets: common.assets,
  }, null, 2) + '\n')
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  if (fs.existsSync(marker)) fs.renameSync(destination, path.join(staging, 'previous'))
  fs.renameSync(stage, destination)
  if (!fs.existsSync(path.join(staging, 'previous'))) fs.rmdirSync(staging)
}

module.exports = { preparePosixDocuments }
if (require.main === module && (process.platform === 'linux' || process.platform === 'darwin')) {
  preparePosixDocuments().catch(error => { console.error(error); process.exitCode = 1 })
}
