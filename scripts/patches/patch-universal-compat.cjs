// SPDX-License-Identifier: MPL-2.0
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const universalDirectory = path.resolve(__dirname, '../../node_modules/@electron/universal')
const expectedVersion = '3.0.6'
const originalHash = '8f26d82c2b9931c5319de1cb49d8922c89e9023b8e3fc746e47d33f146fd6ec0'
const patchedHash = 'b980cae0fbbfc3fac9f349985a1f0eb33b370131e88f45eeb52841102f58e8a1'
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
  if (currentHash === patchedHash) return
  if (currentHash !== originalHash) {
    throw new Error('[universal-compat] Unexpected file-utils.js content; refusing to overwrite an unknown implementation.')
  }

  // Preserve minimatch's existing rule language and directory-presence decisions.
  // All other universal 3 behavior, including SINGLE_ARCH handling, stays intact.
  const patched = "import { minimatch } from 'minimatch';\n" + current
    .replace("return path.matchesGlob(pattern.includes('/') ? filePath : path.basename(filePath), pattern);", 'return minimatch(filePath, pattern, { matchBase: true });')
    .replace('            if (isDir) {\n', '            if (isDir) {\n                entries.set(relPath, null);\n')
    .replace('        const content1 = await fs.promises.readFile(files1.get(relFile));\n', directoryGuard + '        const content1 = await fs.promises.readFile(files1.get(relFile));\n')
  if (hash(patched) !== patchedHash) {
    throw new Error('[universal-compat] Compatibility patch did not produce its expected implementation.')
  }

  fs.writeFileSync(helper, patched)
  console.log('[universal-compat] Patched universal matching and directory-presence compatibility.')
}

patchUniversalCompatibility()
