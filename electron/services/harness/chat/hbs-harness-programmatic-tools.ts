// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { discoverWorkbench } from './workbench-discovery'
import { HARNESS_TOOL_SIZED_IMAGE_INDICES, isJsonObject, readToolSizedImageIndices, serializeJson } from '@hongbaoshu/harness-core'
import type { HarnessContentPart, HarnessTool, HarnessToolExecutionContext, HarnessToolResult, JsonObject, JsonValue } from '@hongbaoshu/harness-core'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { ProgrammaticToolError, type ProgrammaticToolDescription } from '../../tools/programmatic/programmatic-protocol'
import { PROGRAMMATIC_TOOL_NAMES } from '@shared/tools/programmaticToolModelDefinitions'
import { createHbsProgrammaticCatalog, projectToolAccessDefinitions } from './hbs-harness-programmatic-catalog'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'

const referencePrefix = 'tool-result:'

function programMedia(result: Readonly<HarnessToolResult>, toolName?: string) {
  if (toolName === 'generate_image' && isJsonObject(result.metadata?.hbsProgramData)
    && result.metadata.hbsProgramData.delivery === 'file_only') return []
  const sized = readToolSizedImageIndices(result.metadata)
  return result.content.flatMap((part, index) => part.type === 'text' ? []
    : [{ part, toolSized: part.type === 'image' && (sized?.has(index) ?? isComputerUseToolName(toolName)) }])
}

function appendProgramMedia(text: string, groups: Iterable<ReturnType<typeof programMedia>>) {
  const content: HarnessContentPart[] = [{ type: 'text', text }]
  const sized: number[] = []
  for (const group of groups) {
    for (const { part, toolSized } of group) {
      if (toolSized) sized.push(content.length)
      content.push(part)
    }
  }
  return { content, ...(content.some(part => part.type === 'image') ? { metadata: { [HARNESS_TOOL_SIZED_IMAGE_INDICES]: sized } } : {}) }
}

function programContentPart(part: HarnessContentPart): JsonValue {
  if (part.type === 'text') return { type: 'text', text: part.text }
  if (part.type === 'file') {
    return {
      type: 'file',
      mediaType: part.source.mediaType,
      ...(part.name !== undefined ? { name: part.name } : {}),
      ...(part.detail !== undefined ? { detail: part.detail } : {}),
      ...(part.slice !== undefined ? { slice: part.slice as unknown as JsonValue } : {}),
    }
  }
  return {
    type: 'image',
    ...(part.source.mediaType ? { mediaType: part.source.mediaType } : {}),
    ...(part.width !== undefined ? { width: part.width } : {}),
    ...(part.height !== undefined ? { height: part.height } : {}),
    ...(part.name !== undefined ? { name: part.name } : {}),
  }
}

/** Internal metadata, raw image Base64 bytes, and retained MCP envelopes never bloat QuickJS or text output. */
function programView(result: Readonly<HarnessToolResult>, callId: string): JsonObject {
  return { ...retainedScope(result.metadata?.hbsProgramData), status: result.status, content: result.content.map(programContentPart), resultRef: `${referencePrefix}${callId}`,
    ...(result.metadata?.hbsProgramData === undefined ? {} : { data: result.metadata.hbsProgramData }) }
}

function retainedScope(data: JsonValue | undefined): JsonObject {
  if (!isJsonObject(data)) return {}
  if (data.sourceTruncated === true) return { retention: 'source_truncated', notice: 'The source tail was never captured. Retained pages cannot supply it.' }
  if (data.hasMore === true || data.truncated === true || data.scanComplete === false || data.output_complete === false) {
    return { retention: 'partial', notice: 'Only the retained range is shown. Follow the original continuation if still valid. A fresh read may have a different version.' }
  }
  if (isJsonObject(data.contentRange) && typeof data.contentRange.start === 'number' && data.contentRange.start > 0) {
    return { retention: 'partial', notice: 'This is a later window. Earlier content is not included.' }
  }
  return {}
}

// A stored image proves an earlier observation, not permission to send it again.
// Recover the receipt without side effects. A fresh visual check goes through
// view_image and the actual current destination's transfer policy.
function retainedMedia(result: HarnessToolResult & { readonly toolName?: string | undefined }, knownRecipient: boolean) {
  const media = programMedia(result, result.toolName)
  const protectedTool = ['generate_image', 'view_image', 'read', 'file_read', 'read_tool_result'].includes(result.toolName ?? '')
  const aggregate = !result.toolName || ['access_tool_catalog', 'run_tool_script'].includes(result.toolName)
  if (!protectedTool && !(aggregate && (knownRecipient || result.metadata?.protectedImage === true))) return media
  return media.filter(({ part, toolSized }) => part.type !== 'image' || toolSized)
}
const withheld = 'Historical image withheld. Use view_image with the retained file path for a new authorized visual check.'

function readResult(context: HarnessToolExecutionContext, value: JsonValue | undefined) {
  if (typeof value !== 'string' || !value.startsWith(referencePrefix)) throw new ProgrammaticToolError({ name: 'InvalidResultReference', message: 'Use a resultRef returned by a tool call.' })
  const callId = value.slice(referencePrefix.length)
  const result = context.readToolResult?.(callId)
  if (!result) throw new ProgrammaticToolError({ name: 'ResultNotFound', message: 'ResultNotFound: no retained result in this session. Nothing was re-executed. Unread or expired data cannot be recovered by this reference.' })
  return { result, callId }
}

export function createHbsHarnessProgrammaticTools(leaves: readonly HarnessTool[], runCodeEnabled = true, delegatedTask = false,
  discoveryRules?: readonly import('@shared/extensions/pluginDiscovery').DiscoveryRule[],
  activeModel?: import('./hbs-harness-programmatic-catalog').HbsToolDisclosureOptions['activeModel']): readonly HarnessTool[] {
  const deferred = leaves.filter(tool => tool.modelVisibility === 'programmatic')
  const startedAt = Date.now()
  const deferredNames = new Set(deferred.map(tool => tool.name))
  const catalog = createHbsProgrammaticCatalog(runCodeEnabled ? leaves : deferred, discoveryRules)
  const definitions = projectToolAccessDefinitions(deferred, runCodeEnabled, {
    mcpServiceAvailable: leaves.some(tool => tool.name === 'access_mcp_service'),
  })
  if (leaves.some(tool => tool.name === 'access_tool_catalog' || (PROGRAMMATIC_TOOL_NAMES as readonly string[]).includes(resolveBuiltinToolLogicalName(tool.name)))) {
    throw new Error('programmatic_tool_name_conflict')
  }
  const executions = new Map<string, Promise<HarnessToolResult>>()
  const read: HarnessTool['execute'] = context => {
    try {
      const { result, callId } = readResult(context, context.arguments.resultRef)
      const view = result.metadata?.hbsProgramData === undefined
        ? programView(result, callId)
        : { status: result.status, resultRef: `${referencePrefix}${callId}`, data: result.metadata.hbsProgramData }
      const media = retainedMedia(result, !!activeModel)
      const notice = media.length < programMedia(result, result.toolName).length ? { visualNotice: withheld } : {}
      return { status: 'completed', ...appendProgramMedia(serializeJson({ ...view, ...retainedScope(result.metadata?.hbsProgramData), ...notice } as JsonValue), [media]) }
    } catch (error) { return { status: 'failed', content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] } }
  }
  function executeEntryPoint(context: HarnessToolExecutionContext, execute: typeof accessCatalog) {
    const identity = JSON.stringify([context.sessionId, context.turnId, context.modelTurn, context.callId])
    const existing = executions.get(identity)
    if (existing) return existing
    const execution = execute(context)
    executions.set(identity, execution)
    return execution
  }

  async function accessCatalog(context: HarnessToolExecutionContext): Promise<HarnessToolResult> {
    const active = catalog.entries(context.availableToolNames).filter(entry => deferredNames.has(entry.tool.name))
    const fail = (text: string): HarnessToolResult => ({ status: 'failed', content: [{ type: 'text', text }] })
    const { name, names, query, arguments_json: raw } = context.arguments
    const readDefinition = (selected: unknown) => {
      const definition = catalog.get(selected, active)
      if (!definition) return undefined
      const { name, description, inputSchema } = definition
      return { name, description, inputSchema }
    }
    if (names !== undefined) {
      if (name !== undefined || query !== undefined || raw !== undefined) return fail('Use names alone to read multiple tool definitions.')
      if (!Array.isArray(names) || !names.length || !names.every(item => typeof item === 'string' && item.length > 0)) return fail('names must be a non-empty array of tool names.')
      const definitions = [...new Set(names)].map(item => readDefinition(item) ?? { name: item, error: delegatedTask ? 'Tool unavailable in this delegated task.' : 'Tool unavailable in this catalog.' })
      return { status: 'completed', content: [{ type: 'text', text: serializeJson(definitions) }] }
    }
    if (name === undefined && query === '@images') {
      if (delegatedTask || !leaves.some(tool => tool.name === 'view_image')
        || context.availableToolNames && !context.availableToolNames.includes('view_image')) {
        return fail('Image history requires view_image in the current main session.')
      }
      let args: unknown
      try { args = raw === undefined ? {} : typeof raw === 'string' ? JSON.parse(raw) : null } catch { args = null }
      if (!isJsonObject(args) || Object.keys(args).some(key => !['source', 'limit', 'cursor'].includes(key))
        || (args.source !== undefined && args.source !== 'user' && args.source !== 'tool')
        || (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isSafeInteger(args.limit) || args.limit < 1))
        || (args.cursor !== undefined && (typeof args.cursor !== 'string' || !/^\d+\.\d+$/u.test(args.cursor)
          || !args.cursor.split('.').every(item => Number.isSafeInteger(Number(item)))))) {
        return fail('Use @images alone or pass arguments_json with optional source ("user" or "tool"), positive limit and returned cursor.')
      }
      try {
        const { listSessionHistoryImages } = await import('../../persistence/database/session-file-attachments')
        context.signal.throwIfAborted()
        const page = listSessionHistoryImages(context.sessionId, {
          limit: args.limit ?? 25, ...(args.source && { source: args.source }), ...(args.cursor && { cursor: args.cursor }),
        })
        return { status: 'completed', content: [{ type: 'text', text: JSON.stringify({
          ...page, usage: 'Newest first. Use view_image(path) for a selected image. Tool images show the historical capture, not current screen state. Optional arguments_json filters: source ("user" or "tool"), limit, cursor (nextCursor).',
        }) }] }
      } catch {
        context.signal.throwIfAborted()
        return fail('Cannot read image history for the current session.')
      }
    }
    if (name === undefined && query === '@models') {
      if (delegatedTask) return fail('Model directory unavailable in this delegated task.')
      const available = context.availableToolNames && new Set(context.availableToolNames)
      const grants = new Set(leaves.filter(tool => !available || available.has(tool.name)).map(tool => resolveBuiltinToolLogicalName(tool.name)))
      try {
        context.signal.throwIfAborted()
        const { queryAgentModels } = await import('../../providers/catalog/agent-model-query')
        context.signal.throwIfAborted()
        const input: unknown = raw === undefined ? {} : typeof raw === 'string' ? JSON.parse(raw) : null
        const result = queryAgentModels(context.sessionId, grants, input, activeModel)
        return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch {
        context.signal.throwIfAborted()
        return fail('Cannot read model directory. Use query="@models" without arguments_json for available operations.')
      }
    }
    if (name === undefined && raw === undefined && (query === undefined || typeof query === 'string')) {
      if (!delegatedTask && typeof query === 'string' && query.startsWith('@')) {
        context.signal.throwIfAborted()
        const result = discoverWorkbench(context, query, startedAt)
        if (result) return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(result) }] }
      }
      const names = catalog.search(query ?? '', active).map(entry => entry.tool.name)
      return { status: 'completed', content: [{ type: 'text', text: serializeJson(names) }] }
    }
    if (query !== undefined) return fail('Use query to search, or name to read or call one tool.')
    const definition = readDefinition(name)
    if (!definition) return fail(delegatedTask ? 'Tool unavailable in this delegated task.' : 'Choose a currently available tool from this catalog.')
    if (raw === undefined) {
      return { status: 'completed', content: [{ type: 'text', text: serializeJson(definition) }] }
    }
    let args: unknown
    const invalidArgs = 'arguments_json must encode a JSON object matching the selected tool.'
    if (typeof raw !== 'string') return fail(invalidArgs)
    try { args = JSON.parse(raw) } catch { return fail(invalidArgs) }
    if (!isJsonObject(args)) return fail(invalidArgs)
    if (!context.invokeTool) return fail('Tool execution is unavailable.')
    const result = await context.invokeTool({
      id: `catalog_${randomUUID()}`, name: definition.name, arguments: args, argumentsJson: raw,
    }, context.signal)
    // The nested call owns the UI receipt. Forward its model content and image sizing once.
    const protectedImage = ['generate_image', 'view_image', 'extract_keyframes', 'read'].includes(definition.name)
      && result.content.some(part => part.type === 'image')
    const sized = result.metadata?.[HARNESS_TOOL_SIZED_IMAGE_INDICES]
    // Offer the next admitted calls only after a real window lookup. Keep both
    // the model's tool prefix and single-definition catalog reads unchanged.
    const data = result.metadata?.hbsProgramData
    const desktopReady = result.status === 'completed' && definition.name === 'window_manage'
      && args.op === 'list' && !args.wait_ms && !args.cursor
      && isJsonObject(data) && Array.isArray(data.windows) && data.windows.length > 0
      && active.some(entry => entry.tool.name === 'observe') && active.some(entry => entry.tool.name === 'act')
    const content = desktopReady ? [...result.content, { type: 'text' as const, text: [
      'Use the listed window_id with observe({window_id}). Reuse snapshot_id and returned refs for act({window_id,snapshot_id,batch:[{action:"click",target_ref:ref}]}).',
      runCodeEnabled && context.availableToolNames?.includes('run_tool_script')
        ? 'Use run_tool_script to chain tools.hbs.observe and tools.hbs.act locally when the steps are predictable.'
        : 'Use access_tool_catalog with name and arguments_json. Read missing definitions together with names.',
      'Check delivery and post_observation before further input.',
    ].join(' ') }] : result.content
    return { status: result.status, content, ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
      ...(sized === undefined && !protectedImage ? {} : { metadata: {
        ...(sized !== undefined && { [HARNESS_TOOL_SIZED_IMAGE_INDICES]: sized }), ...(protectedImage && { protectedImage }),
      } }) }
  }

  async function executeProgram(context: HarnessToolExecutionContext): Promise<HarnessToolResult> {
    if (!context.invokeTool) return { status: 'failed', content: [{ type: 'text', text: 'Programmatic tool execution requires the shared Harness execution port.' }] }
    const programRunId = randomUUID()
    const admittedEntries = catalog.entries(context.availableToolNames)
    let sequence = 0
    const media = new Map<string, ReturnType<typeof programMedia>>()
    const outcomes: JsonObject[] = []
    const tools: ProgrammaticToolDescription[] = [
      ...admittedEntries.map(({ tool, namespace }) => ({ name: tool.name, namespace })),
      { name: 'search', namespace: 'catalog' }, { name: 'get', namespace: 'catalog' }, { name: 'read', namespace: 'results' },
    ]
    const completed = await runProgrammaticCode({ code: context.arguments.code as string, tools, signal: context.signal,
      executeTool: async (name, args, signal, namespace) => {
        if (signal.aborted || context.signal.aborted) throw new ProgrammaticToolError({ name: 'AbortError', message: 'Program execution is closed.' })
        if (namespace === 'catalog') {
          if (name === 'search') {
            if (args.query !== undefined && typeof args.query !== 'string') throw new ProgrammaticToolError({ name: 'InvalidArguments', message: 'query must be a string.' })
            return catalog.search(typeof args.query === 'string' ? args.query : '', admittedEntries)
              .map(({ tool, namespace }) => ({ name: tool.name, path: `tools.${namespace}[${JSON.stringify(tool.name)}]`, concurrency: tool.concurrency ?? 'serial' }))
          }
          const definition = name === 'get' ? catalog.get(args.name, admittedEntries) : undefined
          if (definition) return definition
          throw new ProgrammaticToolError({ name: 'UnknownTool', message: 'Use an exact name from tools.catalog.search.' })
        }
        if (namespace === 'results') {
          const { result, callId } = readResult(context, args.resultRef)
          const retained = retainedMedia(result, !!activeModel)
          media.set(callId, retained)
          const view = programView(result, callId)
          return retained.length < programMedia(result, result.toolName).length ? { ...view, visualNotice: withheld } : view
        }
        const entry = admittedEntries.find(entry => entry.namespace === namespace && entry.tool.name === name)
        if (!entry) throw new ProgrammaticToolError({ name: 'UnknownTool', message: 'Tool is not in this program catalog.' })
        const callId = `ptc_${programRunId}_${++sequence}`
        const result = await context.invokeTool!({ id: callId, name, arguments: args, argumentsJson: serializeJson(args) }, signal)
        const projected = programView(result, callId)
        const partial = name === 'generate_image' && isJsonObject(projected.data) && projected.data.partial === true
        outcomes.push({ callId, toolName: name, status: result.status, resultRef: projected.resultRef!, ...(partial && { partial }) })
        media.set(callId, programMedia(result, name))
        if (result.status !== 'completed') throw new ProgrammaticToolError({
          name: result.status === 'indeterminate' ? 'ToolOutcomeUnknown' : 'ToolError', ...projected,
          message: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n') || `Tool returned ${result.status}.`,
        })
        return projected
      },
    })
    const unawaited = completed.pendingCalls > 0
    const value = completed.status === 'completed' ? { value: completed.value, logs: [...completed.logs], ...(unawaited ? { warning: 'Program returned with unawaited calls. Their cancellation was requested; inspect retained outcomes before retrying.' } : {}) }
      : { error: completed.error as unknown as JsonValue, logs: [...completed.logs] }
    const summary = { total: outcomes.length, completed: 0, failed: 0, indeterminate: 0, cancelled: 0 }
    const exceptions = outcomes.filter(({ status, partial }) => {
      if (status === 'completed' || status === 'failed' || status === 'indeterminate' || status === 'cancelled') summary[status]++
      return status !== 'completed' || partial === true
    })
    // On interrupted scripts retain even successful references so recovery can avoid repeating effects.
    const toolCalls = completed.status !== 'completed' || unawaited ? outcomes : exceptions
    const report = { ...value, summary, ...(toolCalls.length ? { toolCalls } : {}) }
    const forwarded = appendProgramMedia(serializeJson(report as JsonValue), media.values())
    return { status: completed.status === 'completed' && unawaited ? 'failed' : completed.status,
      content: forwarded.content,
      metadata: { programRunId, programCalls: outcomes, programStatus: completed.status,
        ...(outcomes.some(({ toolName }) => toolName === 'generate_image' || toolName === 'view_image' || toolName === 'extract_keyframes' || toolName === 'read') && { protectedImage: true }), ...forwarded.metadata }, retryable: false }
  }
  return Object.freeze(definitions.map((definition): HarnessTool => definition.name === 'read_tool_result'
    ? { ...definition, concurrency: 'parallel_safe', execute: read }
    : { ...definition, executionKind: 'orchestration',
      execute: context => executeEntryPoint(context, definition.name === 'run_tool_script' ? executeProgram : accessCatalog) }))
}
