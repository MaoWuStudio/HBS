// SPDX-License-Identifier: MPL-2.0
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const universalDirectory = path.resolve(__dirname, '../../node_modules/@electron/universal')
const expectedVersion = '3.0.6'
const originalHash = '8f26d82c2b9931c5319de1cb49d8922c89e9023b8e3fc746e47d33f146fd6ec0'
const patchedHash = 'b980cae0fbbfc3fac9f349985a1f0eb33b370131e88f45eeb52841102f58e8a1'
const originalEntryHash = '56e53746d2214e712115e39d31a5187488c20743eaa7e3b8a69141ad311bfb16'
const patchedEntryHash = '6026e2d246f0a37b868b04ab5690ce335909b5f0f34d22ba1b70029729642f6e'
const directoryGuard = "        const directory1 = files1.get(relFile) === null;\n"
  + "        const directory2 = files2.get(relFile) === null;\n"
  + '        if (directory1 || directory2) {\n'
  + "            results.push({ state: directory1 === directory2 ? 'equal' : 'distinct', name1: name, relativePath });\n"
  + '            continue;\n'
  + '        }\n'
const hash = source => createHash('sha256').update(source).digest('hex')

function patchUniversalCompatibility() {
  // The packaging dependency is absent in production installs with --omit=dev.
  if (!fs.existsSync(universalDirectory)) {
    console.log('[universal-compat] @electron/universal is not installed; skipping its compatibility patch.')
    return
  }

  const { version } = JSON.parse(fs.readFileSync(path.join(universalDirectory, 'package.json'), 'utf8'))
  if (version !== expectedVersion) {
    throw new Error(`[universal-compat] Expected @electron/universal ${expectedVersion}, found ${version}; review its compatibility patch before upgrading.`)
  }

  const helper = path.join(universalDirectory, 'dist/file-utils.js')
  const current = fs.readFileSync(helper, 'utf8')
  const currentHash = hash(current)
  if (currentHash !== originalHash && currentHash !== patchedHash) {
    throw new Error('[universal-compat] Unexpected file-utils.js content; refusing to overwrite an unknown implementation.')
  }

  // Preserve minimatch's existing rule language and directory-presence decisions.
  // All other universal 3 behavior, including SINGLE_ARCH handling, stays intact.
  const patched = currentHash === patchedHash ? current : "import { minimatch } from 'minimatch';\n" + current
    .replace("return path.matchesGlob(pattern.includes('/') ? filePath : path.basename(filePath), pattern);", 'return minimatch(filePath, pattern, { matchBase: true });')
    .replace('            if (isDir) {\n', '            if (isDir) {\n                entries.set(relPath, null);\n')
    .replace('        const content1 = await fs.promises.readFile(files1.get(relFile));\n', directoryGuard + '        const content1 = await fs.promises.readFile(files1.get(relFile));\n')
  if (hash(patched) !== patchedHash) {
    throw new Error('[universal-compat] Compatibility patch did not produce its expected implementation.')
  }

  // plist 6 uses named exports and preserves large integers as bigint. Compare
  // the parsed dictionaries directly, without JSON coercion or precision loss.
  const entry = path.join(universalDirectory, 'dist/index.js')
  const source = fs.readFileSync(entry, 'utf8')
  const entryHash = hash(source)
  if (entryHash !== originalEntryHash && entryHash !== patchedEntryHash) {
    throw new Error('[universal-compat] Unexpected index.js content; refusing to overwrite an unknown implementation.')
  }
  const next = source
    .replace("import plist from 'plist';", "import * as plist from 'plist';")
    .replace("import { promisify } from 'node:util';", "import { isDeepStrictEqual, promisify } from 'node:util';")
    .replace('JSON.stringify(x64Plist) !== JSON.stringify(arm64Plist)', '!isDeepStrictEqual(x64Plist, arm64Plist)')
  if (hash(next) !== patchedEntryHash) throw new Error('[universal-compat] Unexpected patched index.js.')

  // Verify both inputs before writing either. Support a partially applied patch.
  if (currentHash !== patchedHash) fs.writeFileSync(helper, patched)
  if (entryHash !== patchedEntryHash) fs.writeFileSync(entry, next)
  if (currentHash !== patchedHash || entryHash !== patchedEntryHash) {
    console.log('[universal-compat] Patched universal matching, directory presence and plist imports.')
  }
}

patchUniversalCompatibility()
