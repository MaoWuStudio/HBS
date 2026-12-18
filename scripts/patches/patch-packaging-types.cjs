// SPDX-License-Identifier: MPL-2.0
const fs = require('node:fs')
const path = require('node:path')

const builderDirectory = path.resolve(__dirname, '../../node_modules/app-builder-lib')
const expectedVersion = '26.18.0'
const original = 'import type { FilesystemEntry } from "@electron/asar/lib/filesystem";\n'
  + 'export declare function checkFileInArchive(asarFile: string, relativeFile: string, messagePrefix: string): Promise<FilesystemEntry>;\n'
const patched = 'import type * as asar from "@electron/asar";\n'
  + 'type FilesystemEntry = ReturnType<typeof asar.statFile>;\n'
  + 'export declare function checkFileInArchive(asarFile: string, relativeFile: string, messagePrefix: string): Promise<FilesystemEntry>;\n'

function patchPackagingTypes() {
  // app-builder-lib is a development dependency and is absent with --omit=dev.
  if (!fs.existsSync(builderDirectory)) {
    console.log('[packaging-types] app-builder-lib is not installed; skipping its type patch.')
    return
  }

  const { version } = JSON.parse(fs.readFileSync(path.join(builderDirectory, 'package.json'), 'utf8'))
  if (version !== expectedVersion) {
    throw new Error(`[packaging-types] Expected app-builder-lib ${expectedVersion}, found ${version}; review the ASAR type patch before upgrading.`)
  }

  const declaration = path.join(builderDirectory, 'out/asar/asarFileChecker.d.ts')
  const current = fs.readFileSync(declaration, 'utf8')
  if (current === patched) return
  if (current !== original) {
    throw new Error('[packaging-types] Unexpected asarFileChecker.d.ts content; refusing to overwrite an unknown declaration.')
  }

  // ASAR 4 exposes statFile publicly but hides its internal filesystem module.
  // Only its declaration changes: builder 26 still returns a Promise at runtime.
  fs.writeFileSync(declaration, patched)
  console.log('[packaging-types] Patched app-builder-lib ASAR declaration to use its public statFile type.')
}

patchPackagingTypes()
