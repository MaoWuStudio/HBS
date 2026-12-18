// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { checkMobileSyncContracts } from './mobile-sync-contracts.mjs'

try {
  const files = checkMobileSyncContracts(path.resolve(import.meta.dirname, '../..'))
  console.log(`Mobile sync contracts passed (${files.length} files; relative imports, module scope and strict ES2022 compilation).`)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
