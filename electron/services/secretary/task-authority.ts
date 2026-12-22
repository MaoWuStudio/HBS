// SPDX-License-Identifier: MPL-2.0
import type { HbsTaskAuthority } from '@hongbaoshu/frontend-api/plugin'
import { secretaryToolGrant } from './secretary-tool-disclosure'

export function taskAuthority(raw: unknown, defaultReadOnly: boolean): HbsTaskAuthority {
  if (raw === undefined || raw === null) return { readOnly: defaultReadOnly }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('任务授权格式无效。')
  const result: HbsTaskAuthority = { readOnly: defaultReadOnly }
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'readOnly' && typeof value === 'boolean') result.readOnly = value
    else if (
      (key === 'allowedTools' ||
        key === 'allowedConnections' ||
        key === 'allowedDomains' ||
        key === 'allowedRepos') &&
      Array.isArray(value) &&
      value.every((v) => typeof v === 'string' && v.trim())
    )
      result[key] = [...new Set<string>(value)]
    else throw new Error('未知或无效的任务授权字段。')
  }
  return result
}
const observationActions: Readonly<Record<string, readonly string[]>> = {
  secretary_email: ['list_messages', 'search_messages', 'read_message', 'compose_draft'],
  secretary_github: ['list_prs', 'get_pr'],
  secretary_calendar: ['list_events', 'find_free_slots'],
  secretary_drive: ['search_files', 'read_file_text'],
}
// These tools only read, but cannot enforce a routine's connector, repository or domain scope.
const readOnlyTools = new Set([
  'web_fetch', 'web_search', 'file_read', 'glob_files', 'search_files', 'view_image', 'media_read', 'extract_keyframes', 'inspect_runtime',
  'secretary_history', 'get_goal', 'observe', 'inspect_visual',
])
export function allowedTaskTools(admitted: readonly string[], authority: HbsTaskAuthority) {
  const targetRestricted = Boolean(authority.allowedConnections || authority.allowedDomains || authority.allowedRepos)
  const allowed = authority.allowedTools?.map(secretaryToolGrant)
  return admitted.filter(
    (name) =>
      (!allowed || allowed.includes(name)) &&
      ((!targetRestricted && (!authority.readOnly || readOnlyTools.has(name))) ||
        Object.hasOwn(observationActions, name)),
  )
}
export function assertTaskRead(
  authority: HbsTaskAuthority,
  tool: string,
  action: unknown,
  connection: string,
  domains: string[],
  repo?: unknown,
) {
  if (
    (authority.readOnly && !observationActions[tool]?.includes(String(action))) ||
    (authority.allowedTools && !authority.allowedTools.includes(tool)) ||
    (authority.allowedConnections && !authority.allowedConnections.includes(connection)) ||
    (authority.allowedDomains &&
      domains.some((d) => !authority.allowedDomains!.some((v) => d.toLowerCase() === v.toLowerCase()))) ||
    (repo !== undefined &&
      authority.allowedRepos &&
      !authority.allowedRepos.some((v) => v.toLowerCase() === String(repo).toLowerCase()))
  )
    throw new Error('该操作超出任务授权范围。')
}
