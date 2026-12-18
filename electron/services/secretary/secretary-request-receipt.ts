// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { HarnessContentPart, HarnessModelMessage, HarnessModelRequest, HarnessSessionSnapshot, HarnessToolDefinition } from '@hongbaoshu/harness-core'
import type { EffectivePromptSegment } from '@shared/runtime/runtimeContextLedgerContract'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { redactSensitiveReadbackText } from '@shared/runtime/readback/runtimeReadbackRedaction'
import { record } from './secretary-validation'

export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function displayText(text: string) {
  return redactSensitiveReadbackText(text).text
}

function textRef(text: string) {
  return { version: fingerprint(text), tokens: estimateTextTokens(text) }
}
function partRef(part: HarnessContentPart) {
  return part.type === 'text' ? { type: part.type, ...textRef(part.text) }
    : { type: part.type, media: part.source.mediaType }
}
function messageRef(message: HarnessModelMessage) {
  return { role: message.role, parts: message.content.map(partRef),
    calls: message.toolCalls?.map(call => ({ name: call.name, id: call.id, ...textRef(JSON.stringify(call.arguments)) })),
    result: message.toolResult?.toolName, callId: message.toolResult?.callId }
}
export function segmentRef(segment: EffectivePromptSegment) {
  const { id, title, source, placement, cacheAffinity, enabled, content } = segment
  return { id, title, source, placement, cacheAffinity, enabled, ...textRef(content) }
}
export function declarationRef(definition: HarnessToolDefinition) {
  return { name: definition.name, ...textRef(JSON.stringify(definition)) }
}

// Never retain message text, credentials, continuation data, binary sources or model reasoning here.
// A digest is only a match key within a single, already authorized request.
export function requestReceipt(request: HarnessModelRequest, segments: readonly EffectivePromptSegment[]) {
  const system = request.systemPrompt ?? ''
  const declarations = request.tools.map(declarationRef)
  const messages = request.messages.map(messageRef)
  const context = request.context.map(item => ({ parts: item.content.map(partRef) }))
  const systemTokens = estimateTextTokens(system)
  const toolTokens = declarations.reduce((sum, item) => sum + item.tokens, 0)
  const messageTokens = [...messages,...context].reduce((sum, item) =>
    sum + item.parts.reduce((cost, part) => cost + (part.type === 'text' ? part.tokens : 0), 0), 0)
    + messages.flatMap(m => m.calls ?? []).reduce((sum, call) => sum + call.tokens, 0)
  return { systemTokens, toolTokens, messageTokens, messages, context, declarations,
    turnStart: request.turnStartMessageIndex, systemPrefix: request.systemPromptCachePrefixLength,
    trailing: request.trailingUserInstruction && textRef(request.trailingUserInstruction),
    segments: segments.filter(item => item.enabled && item.content && system.includes(item.content)).map(segmentRef) }
}

type Receipt = ReturnType<typeof requestReceipt>

// Do not attach today's body to a historical label. Only exact matches are eligible.
export function readRequestParts(raw: unknown, systemVersion: unknown, session: HarnessSessionSnapshot | null,
  candidates: { segments: readonly EffectivePromptSegment[]; definitions: readonly HarnessToolDefinition[] } | undefined,
  allowed: (tool: string) => boolean) {
  if (!record(raw) || !Array.isArray(raw.messages) || !Array.isArray(raw.declarations) || !Array.isArray(raw.segments)) return
  const receipt = raw as Receipt
  const segments = new Map<string,string>()
  const tools = new Map<string,string>()
  const content = new Map<string,string>()
  const calls = new Map<string,string>()
  for (const segment of candidates?.segments ?? []) {
    if (segment.enabled) segments.set(fingerprint(segment.content),segment.content)
  }
  for (const tool of candidates?.definitions ?? []) tools.set(declarationRef(tool).version,JSON.stringify(tool,null,2))
  const remember = (parts: readonly HarnessContentPart[]) => {
    for (const part of parts) if (part.type === 'text') content.set(fingerprint(part.text),part.text)
  }
  const messages = session?.messages ?? []
  // Summaries and later output may depend on tools no longer granted.
  const toolsReadable = receipt.messages.every(m => (!m.result || allowed(m.result)) && !m.calls?.some(c => !allowed(c.name)))
  for (const message of messages) {
    if (!toolsReadable || message.modelVisibility === 'history_only' || message.toolResult && !allowed(message.toolResult.toolName)) continue
    remember(message.content)
    for (const call of message.toolCalls ?? []) if (allowed(call.name)) {
      calls.set(fingerprint(JSON.stringify(call.arguments)),JSON.stringify(call.arguments,null,2))
    }
  }
  if (toolsReadable && !messages.some(m => m.toolCalls?.some(call => !allowed(call.name)))) {
    for (const checkpoint of session?.contextCheckpoints ?? []) remember(checkpoint.summary)
  }
  const body = (map: Map<string,string>, key: string) => {
    const value = map.get(key)
    return value === undefined ? undefined : displayText(value)
  }
  const system = session?.systemPrompt
  return {
    system: system && fingerprint([system]) === systemVersion ? displayText(system) : undefined,
    segments: receipt.segments.map(item => ({ ...item, body: body(segments,item.version) })),
    declarations: receipt.declarations.map(item => ({ ...item, body: body(tools,item.version) })),
    messages: receipt.messages.map(message => ({ ...message,
      calls: message.calls?.map(call => ({ ...call, body: body(calls,call.version) })),
      parts: message.parts.map(part => ({ ...part, body: part.type === 'text' ? body(content,part.version) : undefined })) })),
  }
}
