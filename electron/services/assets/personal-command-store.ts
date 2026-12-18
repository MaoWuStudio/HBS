// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import {
  parsePersonalCommand,
  personalAssetId,
  personalCommandId,
  type PersonalCommandAsset,
  type PersonalCommandItem,
  type PersonalCommandList,
  type PersonalEdit,
  type PersonalQuery,
} from '@shared/commands/personalCommands'

const listeners = new Set<(id: string, workspacePath: string | null, asset: PersonalCommandAsset | null) => void>()
export function onPersonalCommandChanged(
  listener: (id: string, workspacePath: string | null, asset: PersonalCommandAsset | null) => void,
) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
function parseQuery(query: unknown): PersonalQuery {
  if (
    !query ||
    typeof query !== 'object' ||
    !('workspacePath' in query) ||
    (query.workspacePath !== null && (typeof query.workspacePath !== 'string' || !query.workspacePath.trim()))
  )
    throw new Error('personal_command_invalid_scope')
  const sessionId = 'sessionId' in query ? query.sessionId : null
  if (sessionId != null && (typeof sessionId !== 'string' || !sessionId.trim()))
    throw new Error('personal_command_invalid_session')
  return { workspacePath: query.workspacePath, sessionId }
}
export function personalRevision(asset: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(parsePersonalCommand(asset)))
    .digest('hex')
}
export async function listPersonalCommands(query: unknown): Promise<PersonalCommandList> {
  const scope = parseQuery(query)
  const { readHostAssetInventory } = await import('./host-asset-inventory')
  const inventory = await readHostAssetInventory({ ...scope, kinds: ['personal-command'], fresh: true })
  const errors = inventory.errors.map((error) => error.message)
  const byId = new Map<string, PersonalCommandItem | null>()
  for (const entry of inventory.assets) {
    try {
      const asset = parsePersonalCommand(entry.asset)
      const id = personalCommandId(asset)
      if ((asset.scope === 'global' ? 'profile' : 'workspace') !== entry.scope)
        throw new Error('个人命令的存储位置与声明不一致')
      if (byId.has(id)) {
        byId.set(id, null)
        throw new Error('命令 ID 重复，已停用该入口 ' + id)
      }
      byId.set(id, { asset, revision: personalRevision(asset) })
    } catch (error) {
      errors.push(error instanceof Error ? error.message : '个人命令读取失败')
    }
  }
  return { items: [...byId.values()].filter((item): item is PersonalCommandItem => !!item), errors }
}
export async function readPersonalCommand(
  id: string,
  workspacePath: string | null,
): Promise<PersonalCommandAsset | undefined> {
  personalAssetId(id)
  const { items } = await listPersonalCommands({ workspacePath })
  return items.find(({ asset }) => asset.scope === (workspacePath === null ? 'global' : 'workspace') && asset.id === id)
    ?.asset
}
function parseEdit(raw: unknown): PersonalEdit {
  const { workspacePath } = parseQuery(raw)
  if (!raw || typeof raw !== 'object' || !('id' in raw) || !('asset' in raw) || !('expectedRevision' in raw))
    throw new Error('personal_command_invalid')
  const id = personalAssetId(raw.id)
  const asset = raw.asset === null ? null : parsePersonalCommand(raw.asset)
  const revision = raw.expectedRevision
  if (
    (asset && (id !== asset.id || asset.scope !== (workspacePath === null ? 'global' : 'workspace'))) ||
    !((revision === null && asset) || (typeof revision === 'string' && !!revision))
  )
    throw new Error('personal_command_invalid')
  return { workspacePath, id, asset, expectedRevision: revision }
}

/** Both the editor and configure_agent commit through a fresh inventory and the same final synchronous file guard. */
export async function editPersonalCommand(
  raw: unknown,
  guard?: { assertCurrent(): void; onCommitted?(): void },
): Promise<PersonalCommandItem | null> {
  const { id, asset, workspacePath, expectedRevision } = parseEdit(raw)
  const scope = workspacePath === null ? 'profile' : 'workspace'
  const { deleteHostAssetManifest, writeHostAssetManifest } = await import('./host-asset-inventory')
  const before = await readPersonalCommand(id, workspacePath)
  if ((before ? personalRevision(before) : null) !== expectedRevision) throw new Error('个人命令已变更，请重新载入')
  const checks = { ...guard, assertCurrent: () => guard?.assertCurrent(), commandRevision: expectedRevision }
  let result: PersonalCommandItem | null = null
  if (asset) {
    const saved = await writeHostAssetManifest({ scope, workspacePath, asset }, () => null, checks)
    const next = parsePersonalCommand(saved.asset)
    result = { asset: next, revision: personalRevision(next) }
  } else {
    const receipt = await deleteHostAssetManifest({ scope, workspacePath, kind: 'personal-command', id }, checks)
    if (!receipt.deleted) throw new Error('个人命令未删除')
  }
  for (const listener of listeners) {
    try {
      listener(id, workspacePath, result?.asset ?? null)
    } catch (error) {
      console.error('personal_command_notification_failed', error)
    }
  }
  return result
}
