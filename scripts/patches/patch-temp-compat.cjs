// SPDX-License-Identifier: MPL-2.0
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')

const tempDirectory = path.resolve(__dirname, '../../node_modules/temp')
const expectedVersion = '0.9.4'
const expectedRimrafVersion = '6.1.3'
const originalHash = 'ab00e9972ccbd639a4558519f40ad6839cb2c616b3da6cb9c12dea2828c6c9c9'
const patchedHash = '1bec6b206617b05b91d5008081ba7781a4553001e5c8b275b54b65095f00163c'
const importBridge = "const { native: remove, rimrafSync: removeSync } = require('rimraf');\n"
  + 'let rimraf = function(target, legacyOptions, callback) {\n'
  + '  remove(target, { glob: false, maxRetries: legacyOptions.maxBusyTries, retryDelay: 100 })\n'
  + '    .then(() => callback(null), callback);\n'
  + '};'
const syncBridge = 'const rimrafSync = (target, legacyOptions) => removeSync(target, { glob: false, maxRetries: legacyOptions.maxBusyTries });'
const hash = source => createHash('sha256').update(source).digest('hex')

function patchTempCompatibility() {
  // temp belongs to the development-only packaging chain.
  if (!fs.existsSync(tempDirectory)) {
    console.log('[temp-compat] temp is not installed; skipping its compatibility patch.')
    return
  }

  const manifest = path.join(tempDirectory, 'package.json')
  const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  if (version !== expectedVersion) {
    throw new Error(`[temp-compat] Expected temp ${expectedVersion}, found ${version}; review its compatibility patch before upgrading.`)
  }
  const resolve = createRequire(manifest)
  const rimrafVersion = JSON.parse(fs.readFileSync(resolve.resolve('rimraf/package.json'), 'utf8')).version
  if (rimrafVersion !== expectedRimrafVersion) {
    throw new Error(`[temp-compat] Expected temp's rimraf ${expectedRimrafVersion}, found ${rimrafVersion}; review its cleanup adapter before upgrading.`)
  }

  const implementation = path.join(tempDirectory, 'lib/temp.js')
  const current = fs.readFileSync(implementation, 'utf8')
  const currentHash = hash(current)
  if (currentHash === patchedHash) return
  if (currentHash !== originalHash) {
    throw new Error('[temp-compat] Unexpected temp.js content; refusing to overwrite an unknown implementation.')
  }

  // Tracked temporary paths are literals, including paths already removed by callers.
  // Bridge native async removal to temp's callbacks; leave its sync failure contract intact.
  const patched = current
    .replace("let rimraf     = require('rimraf');", importBridge)
    .replace('const rimrafSync = rimraf.sync;', syncBridge)
  if (hash(patched) !== patchedHash) {
    throw new Error('[temp-compat] Cleanup adapter did not produce its expected implementation.')
  }

  fs.writeFileSync(implementation, patched)
  console.log('[temp-compat] Patched temp cleanup for literal paths and modern rimraf.')
}

patchTempCompatibility()
