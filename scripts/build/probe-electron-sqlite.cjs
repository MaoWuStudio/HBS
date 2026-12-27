// SPDX-License-Identifier: MPL-2.0
// Run inside Electron with ELECTRON_RUN_AS_NODE=1. Only touch a disposable database.
const path = require('node:path')
const { electron, node, modules } = process.versions
if (!electron) throw new Error('SQLite runtime probe requires Electron')
const packaged = process.argv[2] === '--packaged'
const Database = packaged
  ? require(path.resolve(process.argv[3], 'node_modules/better-sqlite3'))
  : require('better-sqlite3')
const nativeBinding = packaged ? undefined : process.argv[2]
const database = new Database(':memory:', nativeBinding ? { nativeBinding } : {})
try {
  const { sqlite, fts5 } = database.prepare(
    "SELECT sqlite_version() AS sqlite, sqlite_compileoption_used('ENABLE_FTS5') AS fts5",
  ).get()
  // CVE-2026-159452 and CVE-2026-159504 affect FTS5 before SQLite 3.55.0.
  const [major, minor] = sqlite.split('.').map(Number)
  if (!(major > 3 || (major === 3 && minor >= 55))) {
    throw new Error(`Loaded SQLite ${sqlite}. HBS requires SQLite 3.55.0 or newer.`)
  }
  // The amalgamation must have been generated with UPDATE_DELETE_LIMIT.
  // A compile option alone does not prove its parser supports this syntax.
  database.exec('CREATE TABLE probe(id INTEGER); DELETE FROM probe LIMIT 1; CREATE VIRTUAL TABLE search_probe USING fts5(body)')
  process.stdout.write(JSON.stringify({ electron, node, modules, sqlite, fts5: Boolean(fts5) }))
} finally {
  database.close()
}
