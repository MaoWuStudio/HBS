// SPDX-License-Identifier: MPL-2.0
import type { AssetStoreScope } from './assetContracts'

/** A leading explicit skill request. The remainder stays the user's task text. */
export interface ChatSkillCommand {
  selector: string | null
  scope?: AssetStoreScope
  task: string
}

export function formatChatSkillCommand(skillId: string, scope?: AssetStoreScope): string {
  const selector = scope ? `@${scope}/${skillId}` : skillId
  return `/skill ${/^[^\s"\\]+$/u.test(selector) ? selector : JSON.stringify(selector)} `
}

interface ParsedSkillCommand extends ChatSkillCommand { rawTask: string }

function selectedSkill(selector: string, rawTask: string): ParsedSkillCommand {
  const scoped = /^@(system|profile|workspace)\/(.+)$/u.exec(selector)
  const task = rawTask.trimStart()
  return scoped ? { selector: scoped[2], scope: scoped[1] as AssetStoreScope, task, rawTask } : { selector, task, rawTask }
}

export function readChatSkillCommand(content: string): ParsedSkillCommand | null {
  const prefix = /^\s*\/skill(?:\s+|$)/iu.exec(content)
  if (!prefix) return null
  const rest = content.slice(prefix[0].length).trimStart()
  if (!rest) return { selector: null, task: '', rawTask: '' }
  if (rest.startsWith('"')) {
    const token = /^"(?:[^"\\]|\\.)*"/u.exec(rest)?.[0]
    if (!token) throw new Error('技能名称的引号尚未闭合。请从 /skill 列表选择技能。')
    let selector: unknown
    try { selector = JSON.parse(token) } catch { throw new Error('技能名称的引号格式无效。请从 /skill 列表选择技能。') }
    const task = rest.slice(token.length)
    if (typeof selector !== 'string' || !selector.trim() || task && !/^\s/u.test(task)) throw new Error('技能名称格式无效。请从 /skill 列表选择技能。')
    return selectedSkill(selector, task)
  }
  const match = /^(\S+)([\s\S]*)$/u.exec(rest)!
  return selectedSkill(match[1], match[2])
}

export function parseChatSkillCommand(content: string): ChatSkillCommand | null {
  const parsed = readChatSkillCommand(content)
  if (!parsed) return null
  return { selector: parsed.selector, task: parsed.task, ...(parsed.scope ? { scope: parsed.scope } : {}) }
}

/** File-selection actions replace only an existing command prefix, preserving the draft body. */
export function insertChatSkillCommand(content: string, skillId: string, scope?: AssetStoreScope): string {
  const command = formatChatSkillCommand(skillId, scope)
  let current: ParsedSkillCommand | null = null
  try { current = readChatSkillCommand(content) } catch { /* An incomplete user draft remains intact as task text. */ }
  return current ? `${command.trimEnd()}${current.rawTask || ' '}` : `${command}${content}`
}
