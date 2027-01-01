// SPDX-License-Identifier: MPL-2.0
import { readToolObject, ToolObjectInputError } from '@shared/tools/toolObjectInput'
import { randomUUID } from 'node:crypto'
import { hostObjectSchemaValidation } from './mcp-tools'
import { discoverWorkbench } from './workbench-discovery'
import { HARNESS_TOOL_SIZED_IMAGE_INDICES, isJsonObject, readToolSizedImageIndices, serializeJson } from '@hongbaoshu/harness-core'
import type { HarnessContentPart, HarnessTool, HarnessToolExecutionContext, HarnessToolResult, JsonObject, JsonValue } from '@hongbaoshu/harness-core'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { ProgrammaticToolError, type ProgrammaticToolDescription } from '../../tools/programmatic/programmatic-protocol'
import { PROGRAMMATIC_TOOL_NAMES } from '@shared/tools/programmaticToolModelDefinitions'
import { createHbsProgrammaticCatalog, projectToolAccessDefinitions } from './programmatic-catalog'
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

/** Summarize only runs of identical successful statuses with consecutive
 * Host-issued IDs. The durable programCalls list and every result stay intact. */
function programReceipts(calls: JsonObject[], runId: string) {
  if (!calls.length) return {}
  const prefix = `ptc_${runId}_`
  const packed: JsonObject[] = []
  for (let i = 0; i < calls.length;) {
    const first = calls[i]!
    const start = i++
    if (first.status === 'completed' && !first.partial && typeof first.callId === 'string') {
      const index = Number(first.callId.slice(prefix.length))
      while (i < calls.length) {
        const next = calls[i]!
        if (next.status !== 'completed' || next.partial || next.toolName !== first.toolName
          || next.callId !== prefix + (index + i - start)) break
        i++
      }
    }
    packed.push(i === start + 1 ? first : {
      ...first, consecutiveCompleted: i - start, throughResultRef: calls[i - 1]!.resultRef!,
    })
  }
  const original = { toolCalls: calls }
  if (packed.length === calls.length) return original
  const compact = { toolCalls: packed,
    rangeNote: 'consecutiveCompleted includes both endpoints. Vary the final numeric suffix from resultRef to throughResultRef to read any receipt via tools.results.read({resultRef}).' }
  return serializeJson(compact).length < serializeJson(original).length ? compact : original
}

export function createHbsHarnessProgrammaticTools(leaves: readonly HarnessTool[], runCodeEnabled = true, delegatedTask = false,
  discoveryRules?: readonly import('@shared/extensions/pluginDiscovery').DiscoveryRule[],
  activeModel?: import('./programmatic-catalog').HbsToolDisclosureOptions['activeModel'], asyncScripts = false,
  getHostTurnPermissionState?: () => Readonly<import('../../tools/permissions/turn-permission-state').HbsTurnPermissionState> | undefined,
  deferredHosted?: import('./programmatic-catalog').HbsToolDisclosureOptions['deferredHosted']): readonly HarnessTool[] {
  const deferred = leaves.filter(tool => tool.modelVisibility === 'programmatic')
  const startedAt = Date.now()
  const deferredNames = new Set(deferred.map(tool => tool.name))
  const catalog = createHbsProgrammaticCatalog(runCodeEnabled ? leaves : deferred, discoveryRules)
  const definitions = projectToolAccessDefinitions(deferred, runCodeEnabled, {
    asyncScripts,
    hostedNames: deferredHosted?.names,
    mcpServiceAvailable: leaves.some(tool => tool.name === 'access_mcp_service'),
  })
  if (leaves.some(tool => tool.name === 'access_tool_catalog' || (PROGRAMMATIC_TOOL_NAMES as readonly string[]).includes(resolveBuiltinToolLogicalName(tool.name)))) {
    throw new Error('programmatic_tool_name_conflict')
  }
  const catalogValidation = hostObjectSchemaValidation(definitions.find(tool => tool.name === 'access_tool_catalog')!.inputSchema)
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

  // Resolve the same admitted leaf for direct and scripted calls. Execution stays
  // with the caller so only the actual leaf owns an approval and a resultRef.
  async function resolveCatalog(context: HarnessToolExecutionContext): Promise<HarnessToolResult | {
    definition: { name: string }; args: JsonObject; raw: JsonValue | undefined; active: ReturnType<typeof catalog.entries>
  }> {
    const active = catalog.entries(context.availableToolNames).filter(entry => deferredNames.has(entry.tool.name))
    const fail = (text: string): HarnessToolResult => ({ status: 'failed', content: [{ type: 'text', text }] })
    const { name, names, query, arguments_json: raw } = context.arguments
    const invalid = (path: string, code: string, message: string): HarnessToolResult => {
      const issues = [{ path, code, message }]
      return { ...fail(serializeJson({ status: 'failed', code: 'invalid_tool_arguments', issues, executed: false })),
        metadata: { code: 'invalid_tool_arguments', issues }, retryable: false }
    }
    const readDefinition = (selected: unknown): (JsonObject & { name: string }) | undefined => {
      if (typeof selected === 'string' && deferredHosted?.names.includes(selected)) {
        context.signal.throwIfAborted()
        deferredHosted.activate(selected)
        return { name: selected, hosted: true, executed: false, instruction: 'Call the hosted tool directly in the next step.' }
      }
      const definition = catalog.get(selected, active)
      if (!definition) return undefined
      const { name, description, inputSchema } = definition
      return { name, description, inputSchema }
    }
    let args: ReturnType<typeof readToolObject>
    try { args = readToolObject(context.arguments, 'arguments', 'arguments_json') } catch (error) {
      if (error instanceof ToolObjectInputError) return invalid(error.path, error.code, error.message)
      throw error
    }
    if (names !== undefined) {
      if (name !== undefined || query !== undefined || args !== undefined) return fail('Use names alone to read multiple tool definitions.')
      if (!Array.isArray(names) || !names.length || !names.every(item => typeof item === 'string' && item.length > 0)) return fail('names must be a non-empty array of tool names.')
      const definitions = [...new Set(names)].map(item => readDefinition(item) ?? { name: item, error: delegatedTask ? 'Tool unavailable in this delegated task.' : 'Tool unavailable in this catalog.' })
      return { status: 'completed', content: [{ type: 'text', text: serializeJson(definitions) }] }
    }
    if (name === undefined && query === '@images') {
      if (delegatedTask || !leaves.some(tool => tool.name === 'view_image')
        || context.availableToolNames && !context.availableToolNames.includes('view_image')) {
        return fail('Image history requires view_image in the current main session.')
      }
      args ??= {}
      if (!isJsonObject(args) || Object.keys(args).some(key => !['source', 'limit', 'cursor'].includes(key))
        || (args.source !== undefined && args.source !== 'user' && args.source !== 'tool')
        || (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isSafeInteger(args.limit) || args.limit < 1))
        || (args.cursor !== undefined && (typeof args.cursor !== 'string' || !/^\d+\.\d+$/u.test(args.cursor)
          || !args.cursor.split('.').every(item => Number.isSafeInteger(Number(item)))))) {
        return fail('Use @images alone or pass arguments with optional source ("user" or "tool"), positive limit and returned cursor.')
      }
      try {
        const { listSessionHistoryImages } = await import('../../persistence/database/session-file-attachments')
        context.signal.throwIfAborted()
        const page = listSessionHistoryImages(context.sessionId, {
          limit: args.limit ?? 25, ...(args.source && { source: args.source }), ...(args.cursor && { cursor: args.cursor }),
        })
        return { status: 'completed', content: [{ type: 'text', text: JSON.stringify({
          ...page, usage: 'Newest first. Use view_image(path) for a selected image. Tool images show the historical capture, not current screen state. Optional arguments filters: source ("user" or "tool"), limit, cursor (nextCursor).',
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
        const result = queryAgentModels(context.sessionId, grants, args ?? {}, activeModel, getHostTurnPermissionState?.())
        return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch {
        context.signal.throwIfAborted()
        return fail('Cannot read model directory. Use query="@models" without arguments for available operations.')
      }
    }
    if (name === undefined && args === undefined && (query === undefined || typeof query === 'string')) {
      if (!delegatedTask && typeof query === 'string' && query.startsWith('@')) {
        context.signal.throwIfAborted()
        const result = discoverWorkbench(context, query, startedAt)
        if (result) return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(result) }] }
      }
      const names = catalog.searchNames(query ?? '', active, deferredHosted?.names ?? [])
      return { status: 'completed', content: [{ type: 'text', text: serializeJson(names) }] }
    }
    if (args !== undefined && name === undefined) {
      return invalid('/name', 'required', 'Execution needs name alongside arguments. Read a definition with name alone. Search with query alone.')
    }
    if (query !== undefined) return invalid('/query', 'conflict', 'Use query to search, or name to read or call one tool.')
    const definition = readDefinition(name)
    if (!definition) return invalid('/name', 'unavailable', delegatedTask ? 'Tool unavailable in this delegated task.' : 'Choose a currently available tool from this catalog. Use {} to list names.')
    if (args === undefined || 'hosted' in definition) {
      return { status: 'completed', content: [{ type: 'text', text: serializeJson(definition) }] }
    }
    if (!isJsonObject(args)) return invalid('/arguments', 'invalid_json_object', 'Expected JSON object.')
    return { definition, args, raw, active }
  }

  async function accessCatalog(context: HarnessToolExecutionContext): Promise<HarnessToolResult> {
    const resolved = await resolveCatalog(context)
    if ('status' in resolved) return resolved
    const { definition, args, raw, active } = resolved
    if (!context.invokeTool) return { status: 'failed', content: [{ type: 'text', text: 'Tool execution is unavailable.' }] }
    const result = await context.invokeTool({
      id: `catalog_${randomUUID()}`, name: definition.name, arguments: args, argumentsJson: typeof raw === 'string' ? raw : serializeJson(args),
    }, context.signal)
    // Core has already validated this call. Preserve its issue paths across the catalog boundary.
    if (result.status === 'failed' && result.metadata?.code === 'invalid_tool_arguments' && Array.isArray(result.metadata.issues)) {
      const issues = result.metadata.issues
      return { status: 'failed', retryable: false, content: [{ type: 'text', text: serializeJson({
        status: 'failed', code: 'invalid_tool_arguments', name: definition.name, issues,
        hint: 'Correct the indicated fields inside arguments. Use name alone to reread inputSchema.',
      }) }], metadata: { code: 'invalid_tool_arguments', issues } }
    }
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
        : 'Use access_tool_catalog with name and arguments. Read missing definitions together with names.',
      'Check delivery and post_observation before further input.',
    ].join(' ') }] : result.content
    return { status: result.status, content, ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
      ...(sized === undefined && !protectedImage ? {} : { metadata: {
        ...(sized !== undefined && { [HARNESS_TOOL_SIZED_IMAGE_INDICES]: sized }), ...(protectedImage && { protectedImage }),
      } }) }
  }

  // This binding belongs to one turn. Native wait handles resolve only backwards,
  // so a speculative call cannot form a cycle or run behind an unrelated tool.
  const scripts = new Map<string, string>()
  async function executeProgram(context: HarnessToolExecutionContext): Promise<HarnessToolResult> {
    const { task_handle: handle, after_success: after } = context.arguments
    const blocked = (message: string): HarnessToolResult => ({
      status: 'failed', retryable: false, content: [{ type: 'text', text: message + ' Script not started.' }],
    })
    if (handle !== undefined || after !== undefined) {
      if (!asyncScripts) return blocked('Async scripts are unavailable on this route.')
      const key = (name: string) => JSON.stringify([context.sessionId, context.turnId, name])
      if (handle !== undefined && (typeof handle !== 'string' || !handle.trim() || scripts.has(key(handle)))) {
        return blocked('Use a unique task_handle.')
      }
      const prior = typeof after === 'string' && scripts.get(key(after))
      if (after !== undefined && (!prior || !context.waitForTools)) return blocked('Unknown script dependency.')
      if (typeof handle === 'string') scripts.set(key(handle), context.callId)
      if (prior && typeof after === 'string') {
        const wait = await context.waitForTools!([after])
        context.signal.throwIfAborted()
        if (wait.status !== 'completed' || wait.callIds[0] !== prior) return blocked('Dependency wait interrupted.')
        const result = context.readToolResult?.(prior)
        const calls = result?.metadata?.programCalls
        if (result?.status !== 'completed' || !Array.isArray(calls)
          || calls.some(item => !isJsonObject(item) || item.status !== 'completed' || item.partial)) {
          return blocked('Previous script failed, was incomplete, or has no retained receipt.')
        }
      }
    }
    if (!context.invokeTool) return { status: 'failed', content: [{ type: 'text', text: 'Programmatic tool execution requires the shared Harness execution port.' }] }
    const selection = context.arguments.media ?? 'all'
    if (selection !== 'all' && selection !== 'last' && selection !== 'selected' && selection !== 'none') {
      return { status: 'failed', content: [{ type: 'text', text: 'Invalid media selection.' }] }
    }
    const programRunId = randomUUID()
    const admittedEntries = catalog.entries(context.availableToolNames)
    let sequence = 0
    const media = new Map<string, ReturnType<typeof programMedia>>()
    const outcomes: JsonObject[] = []
    const entryEnabled = (name: string) => !context.availableToolNames || context.availableToolNames.includes(name)
    const tools: ProgrammaticToolDescription[] = [
      ...['access_tool_catalog', 'read_tool_result'].filter(entryEnabled).map(name => ({ name, namespace: 'hbs' as const })),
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
        if (namespace === 'hbs' && name === 'read_tool_result' && entryEnabled(name)) {
          if (Object.keys(args).some(key => key !== 'resultRef')) {
            throw new ProgrammaticToolError({ name: 'InvalidArguments', message: 'Pass only resultRef.' })
          }
          namespace = 'results'
        }
        if (namespace === 'results') {
          const { result, callId } = readResult(context, args.resultRef)
          const retained = retainedMedia(result, !!activeModel)
          media.set(callId, retained)
          const view = programView(result, callId)
          return retained.length < programMedia(result, result.toolName).length ? { ...view, visualNotice: withheld } : view
        }
        if (namespace === 'hbs' && name === 'access_tool_catalog' && entryEnabled(name)) {
          const checked = await catalogValidation.validate(args)
          if (!checked.valid) throw new ProgrammaticToolError({ name: 'InvalidArguments', message: JSON.stringify(checked.issues) })
          const resolved = await resolveCatalog({ ...context, arguments: args, signal })
          if ('status' in resolved) {
            const message = resolved.content[0]
            if (resolved.status !== 'completed' || message?.type !== 'text') {
              throw new ProgrammaticToolError({ name: 'ToolError', message: message?.type === 'text' ? message.text : 'Catalog lookup failed.' })
            }
            return { status: resolved.status, data: JSON.parse(message.text) as JsonValue }
          }
          name = resolved.definition.name
          args = resolved.args
          namespace = name.startsWith('mcp_') ? 'mcp' : 'hbs'
        }
        const entry = admittedEntries.find(entry => entry.namespace === namespace && entry.tool.name === name)
        if (!entry) throw new ProgrammaticToolError({ name: 'UnknownTool', message: 'Tool is not in this program catalog.' })
        const callId = `ptc_${programRunId}_${++sequence}`
        // Reserve insertion order before dispatch. A slow earlier call can settle last.
        if (selection !== 'all') media.set(callId, [])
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
    const available = [...media].filter(([, parts]) => parts.length)
    let included = available
    let mediaError: string | undefined
    if (selection === 'none') included = []
    if (selection === 'last') included = available.slice(-1)
    if (selection === 'selected') {
      const refs = completed.status === 'completed' && isJsonObject(completed.value) ? completed.value.mediaRefs : undefined
      const byRef = new Map(available.map(pair => [referencePrefix + pair[0], pair] as const))
      included = []
      if (Array.isArray(refs) && refs.every(ref => typeof ref === 'string' && byRef.has(ref))) {
        included = [...new Set(refs as string[])].map(ref => byRef.get(ref)!)
      } else if (completed.status === 'completed') {
        mediaError = 'Return mediaRefs with media resultRefs from this script. Calls already ran. Check receipts before retrying.'
      }
    }
    const sent = new Set(included.map(([id]) => id))
    const omitted = available.flatMap(([id]) => sent.has(id) ? [] : [referencePrefix + id])
    const report = { ...value, summary, ...(completed.fieldHints?.length && { fieldHints: completed.fieldHints }),
      ...programReceipts(toolCalls, programRunId),
      ...(omitted.length > 0 && { omittedMediaRefs: omitted }), ...(mediaError && { mediaError }) }
    const forwarded = appendProgramMedia(serializeJson(report as JsonValue), included.map(([, parts]) => parts))
    return { status: completed.status === 'completed' && (unawaited || mediaError) ? 'failed' : completed.status,
      content: forwarded.content,
      metadata: { programRunId, programCalls: outcomes, programStatus: completed.status,
        ...(outcomes.some(({ toolName }) => toolName === 'generate_image' || toolName === 'view_image' || toolName === 'extract_keyframes' || toolName === 'read') && { protectedImage: true }), ...forwarded.metadata }, retryable: false }
  }
  return Object.freeze(definitions.map((definition): HarnessTool => definition.name === 'read_tool_result'
    ? { ...definition, concurrency: 'parallel_safe', execute: read }
    : { ...definition, executionKind: 'orchestration',
      ...(definition.async && { asyncSampling: 'named' as const }),
      ...(definition.name === 'access_tool_catalog' && catalogValidation),
      execute: context => executeEntryPoint(context, definition.name === 'run_tool_script' ? executeProgram : accessCatalog) }))
}
