// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { link, lstat } from 'node:fs/promises'
import { extname, join, relative } from 'node:path'
import { below } from '../leaseAndSlotResolver.ts'
import { slotFile, storedPath, type Engine, type ProjectAccess } from '../engine.ts'

/** Only detached, plugin-owned media may be linked into this installation's existing media area.
 * Mounted workspaces always use a revocable slot URL. Neither path recreates a file lease. */
export async function managedPreview(engine: Engine, project: ProjectAccess, path: string) {
  const file = await storedPath(engine, project, path)
  const info = await lstat(file, { bigint: true })
  if (!info.isFile()) throw Error('素材不是普通文件')
  const slot = slotFile(project, file)
  if (slot) return { slot }
  const folder = await below(engine.root, ['media'], true)
  const token = createHash('sha256').update(JSON.stringify([
    project.id, relative(engine.root, file), String(info.dev), String(info.ino), String(info.mtimeNs),
  ])).digest('hex')
  const name = 'studio-' + token + extname(file)
  const target = join(folder, name)
  try {
    await link(file, target)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
  const linked = await lstat(target, { bigint: true })
  if (!linked.isFile() || linked.dev !== info.dev || linked.ino !== info.ino) throw Error('素材副本已更改')
  return { slot: null, url: '/__plugin-data/media/' + name }
}
