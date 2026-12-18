// SPDX-License-Identifier: MPL-2.0
// Linux Sharp needs a non-Electron Node process. Ship the official executable
// with its license so desktop users do not need a system Node installation.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { downloadArtifact } = require('./download-locked-artifact.cjs')

// https://nodejs.org/dist/v24.22.1/SHASUMS256.txt
const version = '24.22.1'
const hashes = {
  x64: '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6',
  arm64: 'dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e',
}

async function prepareLinuxNode() {
  const stem = 'node-v' + version + '-linux-' + process.arch
  const filename = stem + '.tar.xz'
  const build = path.resolve(__dirname, '../../build')
  const archive = await downloadArtifact(path.join(build, 'native-vendor/node'), {
    filename, sha256: hashes[process.arch], url: 'https://nodejs.org/dist/v' + version + '/' + filename,
  })
  const target = path.join(build, 'linux-node', process.arch)
  fs.mkdirSync(target, { recursive: true })
  const temp = fs.mkdtempSync(path.join(target, 'extract-'))
  try {
    execFileSync('/usr/bin/tar', ['-xJf', archive, '-C', temp, '--strip-components=1', stem + '/bin/node', stem + '/LICENSE'])
    const binary = path.join(temp, 'bin/node')
    const actual = execFileSync(binary, ['-p', 'process.arch + ":" + process.versions.node'], { encoding: 'utf8', env: {} })
    if (actual.trim() !== process.arch + ':' + version) throw new Error('Unexpected Node build for Sharp')
    fs.renameSync(binary, path.join(target, 'hbs-node'))
    fs.renameSync(path.join(temp, 'LICENSE'), path.join(target, 'NODE-LICENSE.txt'))
  } finally {
    if (path.dirname(temp) === target) fs.rmSync(temp, { recursive: true, force: true })
  }
}

module.exports = { prepareLinuxNode }
