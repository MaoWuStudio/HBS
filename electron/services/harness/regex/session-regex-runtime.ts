// SPDX-License-Identifier: MPL-2.0
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { isJsonObject } from '@hongbaoshu/harness-core'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  BUILTIN_REGEX_RULE_PACKS, createStreamingVaultRehydrator, evaluateRegexPipeline, type RegexEvaluationContext,
  type RegexRulePack, type RegexStage,
} from '@shared/regex'
import type { PromptSceneSource } from '@shared/runtime/runtimeContextLedgerContract'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import type {
  HarnessContentPart, HarnessExternalContext, HarnessModel, HarnessModelRequest,
  HarnessSteeringInput, HarnessTool, JsonObject, JsonValue,
} from '@hongbaoshu/harness-core'
import { sessionRegexVault } from './session-regex-vaults'

export function isRemoteModelEndpoint(config: string | { provider?: string | undefined; baseUrl?: string | undefined }): boolean {
  const url = typeof config === 'string' ? config : config.baseUrl
  if (!url) return typeof config === 'string' || config.provider?.toLowerCase() !== 'ollama'
  if (url.toLowerCase() === 'ollama') return false
  const endpoint = url.includes('://') ? url : 'http://' + url
  return !isLoopbackProviderEndpoint(endpoint)
}

export function regexSceneIds(scene?: PromptSceneSource, secretary = false): string[] {
  if (!scene) return [secretary ? 'secretary' : 'chat']
  const ids = new Set<string>(secretary ? ['secretary'] : [])
  for (const owner of [scene.extensionId, scene.packageId]) {
    ids.add('extension:' + owner)
    if (scene.slotId) { ids.add(scene.slotId); ids.add('slot:' + owner + '/' + scene.slotId) }
    if (scene.sessionProfileId) { ids.add(scene.sessionProfileId); ids.add('profile:' + owner + '/' + scene.sessionProfileId) }
  }
  return [...ids]
}

function mapStrings(value: JsonValue, transform: (text: string) => string): JsonValue {
  if (typeof value === 'string') return transform(value)
  if (Array.isArray(value)) return value.map(item => mapStrings(item, transform))
  if (value && typeof value === 'object') return mapObject(value as JsonObject, transform)
  return value
}

function mapObject(value: JsonObject, transform: (text: string) => string): JsonObject {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, transform)]))
}

const textContext = (text: string): HarnessExternalContext => ({ label: 'Regex', content: [{ type: 'text', text }] })
const readTools = new Set(['file_read', 'read_file', 'list_files', 'editing.open', 'editing.read', 'search_files', 'glob_files', 'web_fetch', 'web_search', 'read_program_result', 'read_attachment'])
const editTools = new Set(['file_edit', 'edit_file', 'file_write', 'write_file', 'edit_document', 'write_document', 'editing.checkpoint', 'editing.transact'])
const bodyFields = new Set(['content', 'new_string', 'replacement', 'text', 'markdown', 'insert'])

export class RegexRuleBlockedError extends Error {}

export const regexToolExecution = new AsyncLocalStorage<SessionRegexRuntime>()
export const regexMcpTarget = Symbol('regexMcpTarget')
export type RegexAwareTool = HarnessTool & { [regexMcpTarget]?: { remote: boolean; name: string } }

export class SessionRegexRuntime {
  readonly vault
  private readonly stages: ReadonlySet<RegexStage>
  constructor(private readonly sessionId: string, readonly context: RegexEvaluationContext, private readonly packs: readonly RegexRulePack[] = BUILTIN_REGEX_RULE_PACKS) {
    this.vault = sessionRegexVault(sessionId)
    this.stages = new Set(packs.filter(pack => pack.enabled).flatMap(pack => pack.rules.filter(rule => rule.enabled).flatMap(rule => rule.stages)))
  }

  withContext(context: RegexEvaluationContext): SessionRegexRuntime {
    return new SessionRegexRuntime(this.sessionId, { ...this.context, ...context }, this.packs)
  }

  private evaluate(text: string, stage: RegexStage, extra?: RegexEvaluationContext) {
    const result = evaluateRegexPipeline({ text, stage, packs: this.packs, context: { ...this.context, ...extra }, ...(stage !== 'output_persist' && { vault: this.vault }) })
    if (result.blocked) throw new RegexRuleBlockedError(result.blockReason)
    return result
  }

  private parts(parts: readonly HarnessContentPart[], stage: RegexStage, context: RegexEvaluationContext, extra: HarnessExternalContext[]) {
    if (!this.stages.has(stage)) return parts
    return parts.map(part => {
      if (part.type !== 'text') return part
      const result = this.evaluate(part.text, stage, context)
      extra.push(...result.additionalContext.map(textContext))
      return result.changed ? { ...part, text: result.text } : part
    })
  }

  userInput(input: Pick<HarnessSteeringInput, 'message' | 'context'>) {
    const extra: HarnessExternalContext[] = []
    const message = this.parts(input.message, 'user_input', { messageDepth: 0 }, extra)
    return { message, context: [...input.context ?? [], ...extra] }
  }

  project(request: HarnessModelRequest): HarnessModelRequest {
    const hasStage = this.stages.has('prompt_projection')
    const remaskKnown = this.vault.size > 0 && this.context.isRemoteProvider !== false
    if (!hasStage && !remaskKnown) return request
    const extra: HarnessExternalContext[] = []
    const projectText = (text: string, context: RegexEvaluationContext) => {
      let next = text
      if (hasStage) {
        const result = this.evaluate(next, 'prompt_projection', context)
        extra.push(...result.additionalContext.map(textContext))
        next = result.text
      }
      return remaskKnown ? this.vault.maskKnownOriginals(next) : next
    }
    const projectParts = (parts: readonly HarnessContentPart[], context: RegexEvaluationContext, out: HarnessExternalContext[]) => (
      parts.map(part => {
        if (part.type !== 'text') return part
        let next = part.text
        if (hasStage) {
          const result = this.evaluate(next, 'prompt_projection', context)
          out.push(...result.additionalContext.map(textContext))
          next = result.text
        }
        if (remaskKnown) next = this.vault.maskKnownOriginals(next)
        return next !== part.text ? { ...part, text: next } : part
      })
    )
    const messages = request.messages.map((message, index) => {
      const context = { messageDepth: request.messages.length - 1 - index }
      const content = projectParts(message.content, context, extra)
      const toolCalls = message.toolCalls?.map(call => {
        let changed = false
        const transform = (text: string) => {
          const next = projectText(text, context)
          changed ||= next !== text
          return next
        }
        if (!call.arguments) return { ...call, argumentsJson: transform(call.argumentsJson) }
        const args = mapObject(call.arguments, transform)
        return changed ? { ...call, arguments: args, argumentsJson: JSON.stringify(args) } : call
      })
      return { ...message, content, ...(toolCalls && { toolCalls }) }
    })
    const context = request.context.map(entry => ({ ...entry, content: projectParts(entry.content, {}, extra) }))
    const steering = request.steering
    const trailing = request.trailingUserInstruction === undefined ? undefined : projectText(request.trailingUserInstruction, { messageDepth: 0 })
    return { ...request, ...(trailing === undefined ? {} : { trailingUserInstruction: trailing }), messages, context: [...context, ...extra], ...(steering && { steering: {
      ...steering, receive: async () => (await steering.receive()).map(input => {
        const added: HarnessExternalContext[] = []
        const message = projectParts(input.message, { messageDepth: 0 }, added)
        const projected = input.context?.map(entry => ({ ...entry, content: projectParts(entry.content, {}, added) }))
        return { ...input, message, context: [...projected ?? [], ...added] }
      }),
    } }) }
  }

  model(model: HarnessModel): HarnessModel {
    return {
      get capabilities() { return model.capabilities },
      ...(model.releaseTurn && { releaseTurn: model.releaseTurn.bind(model) }),
      stream: request => this.stream(model, request),
    }
  }

  async *stream(model: HarnessModel, request: HarnessModelRequest) {
    const rehydrator = createStreamingVaultRehydrator(this.vault)
    try {
      for await (const event of model.stream(this.project(request))) {
        if (event.type === 'text_delta') {
          const delta = rehydrator.push(event.delta)
          if (delta) yield { type: 'text_delta' as const, delta }
        } else if (event.type === 'final_output' && this.vault.size) {
          yield { ...event, value: mapObject(event.value, text => this.vault.rehydrateText(text).text) }
        } else {
          if (event.type === 'done' || event.type === 'error') {
            const delta = rehydrator.flush()
            if (delta) yield { type: 'text_delta' as const, delta }
          }
          yield event
        }
      }
    } catch (error) {
      const pending = rehydrator.flush()
      if (pending) yield { type: 'text_delta' as const, delta: pending }
      throw error
    }
    const tail = rehydrator.flush()
    if (tail) yield { type: 'text_delta' as const, delta: tail }
  }

  persist(text: string, filePath?: string): string {
    return this.stages.has('output_persist') ? this.evaluate(text, 'output_persist', { filePath }).text : text
  }

  private projectRead(value: JsonValue, path: string | undefined, notes: Set<string>, grep: boolean, key?: string): JsonValue {
    if (typeof value === 'string') {
      // Inline grep uses path:line:text, while paged grep supplies a path on each row.
      const filePath = grep && key === 'matches' ? /^(.+?):\d+:/u.exec(value)?.[1] ?? path : path
      const result = this.evaluate(value, 'tool_read', { filePath })
      for (const note of result.additionalContext) notes.add(note)
      return result.text
    }
    if (Array.isArray(value)) return value.map(item => this.projectRead(item, path, notes, grep, key))
    if (!value || typeof value !== 'object') return value
    const row = value as JsonObject
    const filePath = grep && typeof row.path === 'string' ? row.path : path
    return Object.fromEntries(Object.entries(row).map(([field, item]) => [field, this.projectRead(item, filePath, notes, grep, field)]))
  }

  tool(tool: RegexAwareTool): HarnessTool {
    const target = tool[regexMcpTarget]
    const remoteMcp = target?.remote
    const name = target?.name ?? tool.name
    const logical = resolveBuiltinToolLogicalName(name)
    // Catalog and script dispatch bind the actual leaf tool and validate its arguments.
    if (!target && (logical === 'access_mcp_service' || logical === 'access_tool_catalog' || logical === 'run_code')) {
      return { ...tool, execute: execution => regexToolExecution.run(this, () => tool.execute(execution)) }
    }
    const restore = (args: JsonObject) => this.vault.size && !remoteMcp
      ? mapObject(args, text => this.vault.rehydrateText(text).text) : args
    return { ...tool,
      ...(tool.validate && { validate: (args: JsonObject) => tool.validate!(restore(args)) }),
      execute: async execution => {
        let args = restore(execution.arguments)
        const path = [args.filePath, args.path, args.file_path, args.url].find((item): item is string => typeof item === 'string')
        if (!remoteMcp && this.stages.has('output_persist') && editTools.has(logical)) {
          // Only descend into editor operation containers. Selectors can themselves be
          // objects with a text field (for example target.text) and must stay exact.
          const format = (fields: JsonObject): JsonObject => Object.fromEntries(Object.entries(fields).map(([key, value]) => {
            if (typeof value === 'string' && bodyFields.has(key)) return [key, this.persist(value, path)]
            if (['edits', 'operations'].includes(key) && Array.isArray(value)) return [key, value.map(item =>
              item && typeof item === 'object' && !Array.isArray(item) ? format(item as JsonObject) : item)]
            return [key, value]
          }))
          args = format(args)
        }
        const result = await regexToolExecution.run(this, () => tool.execute({ ...execution, arguments: args }))
        if (!this.stages.has('tool_read') || !readTools.has(logical) && !target && !name.startsWith('mcp_')) return result
        try {
          const data = result.metadata?.hbsProgramData
          const sourcePath = isChatAttachmentReadAddress(path) && isJsonObject(data) && typeof data.name === 'string' ? data.name : path
          const notes = new Set<string>()
          const grep = logical === 'search_files'
          const content = result.content.map(part => {
            if (part.type !== 'text') return part
            if (grep && /^\s*[[{]/u.test(part.text)) {
              let parsed: JsonValue | undefined
              try { parsed = JSON.parse(part.text) as JsonValue } catch { /* A plain-text result still goes through tool_read. */ }
              if (parsed !== undefined) return { ...part, text: JSON.stringify(this.projectRead(parsed, sourcePath, notes, true)) }
            }
            const evaluated = this.evaluate(part.text, 'tool_read', { filePath: sourcePath })
            for (const note of evaluated.additionalContext) notes.add(note)
            return evaluated.changed ? { ...part, text: evaluated.text } : part
          })
          // Programmatic consumers can request structured tool results separately from content.
          const meta = result.metadata
          const metadata = meta && { ...meta,
            ...(meta.hbsProgramData !== undefined && { hbsProgramData: this.projectRead(meta.hbsProgramData, sourcePath, notes, grep) }),
            ...(typeof meta.hbsMcpToolResultJson === 'string' && { hbsMcpToolResultJson: this.projectRead(meta.hbsMcpToolResultJson, sourcePath, notes, grep) }),
          }
          return { ...result, content: [...content, ...Array.from(notes, text => ({ type: 'text' as const, text }))], ...(metadata && { metadata }) }
        } catch (error) {
          if (!(error instanceof RegexRuleBlockedError)) throw error
          return { status: 'failed', retryable: true, content: [{ type: 'text', text: error.message }] }
        }
      },
    }
  }
}
