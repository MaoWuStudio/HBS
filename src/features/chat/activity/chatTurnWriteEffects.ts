// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { collectChatDeliveredArtifacts } from '@shared/chat/chatArtifactDelivery'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { collectRuntimeCapabilitySystemAttachments, getRuntimeCapabilityChainItems } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { getCanonicalToolRegistryEntry, getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import { getRuntimeCapabilityItemState, getRuntimeShortLineKind } from '@/features/runtime/runtimeCapabilityShortLine'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import { collectTurnEditedFiles } from '../attachments/editedFilesProjection'

export type ChatTurnFileEffect = 'edit' | 'create' | 'delete' | 'move'

export interface ChatTurnWriteEffects {
  readonly files: readonly { readonly path: string; readonly effect: ChatTurnFileEffect }[]
  readonly commands: readonly string[]
}

/** 改动说明挂在引用的批注上：批注 id 带这个前缀，界面据此把它画成「改动说明」胶囊而不是普通引用。 */
export const EDIT_REVISION_NOTE_ANNOTATION_PREFIX = 'hbs-edit-revision:'

export function isEditRevisionNoteQuote(quote: Pick<ChatUserTurnDraftQuote, 'annotation'>): boolean {
  return Boolean(quote.annotation?.id?.startsWith(EDIT_REVISION_NOTE_ANNOTATION_PREFIX))
}

/** 模型收到的原文：引用正文是清单，批注是让它先改回去的那句话。 */
export function editRevisionNoteText(quote: Pick<ChatUserTurnDraftQuote, 'text' | 'annotation'>): string {
  return [quote.text, quote.annotation?.note].filter(Boolean).join('\n')
}

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
const logicalName = (name: string) => (getCanonicalToolRegistryEntry(name) ?? getCanonicalToolRegistryEntryByWireName(name))?.logicalName ?? name
/** 同一个文件多种写法时，列表里只写影响最大的那一种。 */
const RANK: Record<ChatTurnFileEffect, number> = { edit: 0, move: 1, create: 2, delete: 3 }

function relative(path: string, workspacePath: string | undefined): string {
  if (!workspacePath) return path
  const root = workspacePath.replace(/[\\/]+$/u, '')
  return path.toLowerCase().startsWith(`${root.toLowerCase()}`) && /[\\/]/u.test(path.charAt(root.length))
    ? path.slice(root.length + 1)
    : path
}

/**
 * 以 `userMessageId` 开头的这一轮（到下一条用户消息为止）在对话之外做了什么：写文件
 * （编辑 / 新建 / 删除 / 移动）和执行命令。交付卡本身只证明文件被读取。
 */
export function collectTurnWriteEffects(messages: readonly ChatMessage[], userMessageId: string): ChatTurnWriteEffects {
  const start = messages.findIndex((message) => message.id === userMessageId)
  if (start < 0) return { files: [], commands: [] }
  const next = messages.findIndex((message, index) => index > start && message.role === 'user')
  const turn = messages.slice(start, next < 0 ? undefined : next)
  const files = new Map<string, ChatTurnFileEffect>()
  const commands: string[] = []
  const addFile = (path: string | undefined, effect: ChatTurnFileEffect) => {
    if (!path) return
    const previous = files.get(path)
    if (previous === undefined || RANK[effect] > RANK[previous]) files.set(path, effect)
  }
  const addCommand = (command: string | undefined) => { if (command && !commands.includes(command)) commands.push(command) }
  const attached = collectRuntimeCapabilitySystemAttachments(turn)
  for (const message of turn) {
    if (message.role !== 'assistant') continue
    for (const item of [...getRuntimeCapabilityChainItems(message), ...attached.get(message.id) ?? []]) {
      const kind = getRuntimeShortLineKind(item)
      const state = getRuntimeCapabilityItemState(item)
      const summary = item.outputSummary ?? {}
      // 失败的命令也可能已经改过东西；只有被拦下、根本没跑的不算
      if (kind === 'command' || kind === 'verify') { if (state !== 'blocked') addCommand(text(summary.command)); continue }
      if (state !== 'completed') continue
      const target = text(summary.workspaceFile) ?? text(summary.path)
      if (kind === 'create') addFile(target, 'create')
      else if (kind === 'edit') addFile(target, 'edit')
      else if (kind === 'delete') addFile(target, 'delete')
      else if (kind === 'move' || kind === 'rename') addFile(text(summary.sourceFile) ?? target, 'move')
    }
    // 文件写入由上面的运行记录和下面的编辑投影认；Provider 原生调用这里只补命令原文
    for (const call of message.toolCalls ?? []) {
      const name = logicalName(call.name)
      if ((name === 'run_command' || name === 'run_verification_command') && call.status !== 'pending') addCommand(text(call.arguments?.command))
    }
  }
  for (const edited of collectTurnEditedFiles(turn).values()) for (const file of edited) addFile(file.path, 'edit')
  const imageGenerationCalls = turn.flatMap(message => message.role === 'assistant'
    ? message.toolCalls?.filter(call => logicalName(call.name) === GENERATE_IMAGE_TOOL_NAME) ?? [] : [])
  for (const artifact of collectChatDeliveredArtifacts(imageGenerationCalls)) {
    const path = artifact.kind === 'image' ? relative(artifact.path, artifact.workspacePath) : undefined
    if (path && !files.has(path)) files.set(path, 'create')
  }
  return { files: [...files].map(([path, effect]) => ({ path, effect })), commands }
}

export function chatTurnFileEffectLabel(effect: ChatTurnFileEffect, uiText: PrototypeText): string {
  return effect === 'create' ? uiText('新建') : effect === 'delete' ? uiText('删除') : effect === 'move' ? uiText('移动') : uiText('编辑')
}

/** W18 改动说明：没有文件快照，改回去交给模型。清单写全，不按确认框的 5 条截断。 */
export function buildEditRevisionNoteQuote(effects: ChatTurnWriteEffects, replacedMessageId: string, uiText: PrototypeText): ChatUserTurnDraftQuote {
  const lines: string[] = []
  if (effects.files.length) {
    lines.push(uiText('上一版（已被替换）改动过这些文件：'))
    for (const file of effects.files) lines.push(`- ${file.path}（${chatTurnFileEffectLabel(file.effect, uiText)}）`)
  }
  if (effects.commands.length) {
    lines.push(effects.files.length ? uiText('还执行过这些命令，它们改了什么无法确定：') : uiText('上一版（已被替换）执行过这些命令，它们改了什么无法确定：'))
    for (const command of effects.commands) lines.push(`- ${command}`)
  }
  return {
    sourceRole: 'system', scope: 'message', sourceLabel: uiText('改动说明'), text: lines.join('\n'),
    annotation: { id: `${EDIT_REVISION_NOTE_ANNOTATION_PREFIX}${replacedMessageId}`, note: uiText('请先把这些改动恢复到修改前的样子，再处理下面的消息。') },
  }
}
