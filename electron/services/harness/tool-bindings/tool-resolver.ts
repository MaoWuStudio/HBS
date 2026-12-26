// SPDX-License-Identifier: MPL-2.0
import { regexMcpTarget } from '../regex/session-regex-runtime'
import {
  HARNESS_TOOL_SIZED_IMAGE_INDICES,
  assertObjectJsonSchema,
  decodeHarnessContent,
  isJsonObject,
  isJsonValue,
  cloneFrozenJsonValue,
  type HarnessContentPart,
  type HarnessTool,
  type HarnessToolDefinition,
  type HarnessToolExecutionContext,
  type HarnessToolResolver,
  type HarnessToolResolverContext,
  type HarnessToolResult,
  type JsonObject,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import {
  TOOL_CALL_DISPLAY_METADATA_KEY,
  mergeToolCallDisplayJson, projectToolCallDisplayJson,
} from '@shared/runtime/readback/toolCallDisplay'
import { withApprovalReviewDisplay } from '../../tools/permissions/approval-review-display'

export interface HbsHarnessToolRegistration {
  readonly regexMcp?: { remote: boolean; name: string }
  readonly executionKind?: HarnessTool['executionKind']
  readonly capabilityId: string
  readonly displayJson?: string
  readonly definition: Readonly<HarnessToolDefinition>
  readonly concurrency?: 'serial' | 'parallel_safe'
  readonly schemaValidation?: HarnessTool['schemaValidation']
  readonly validate?: HarnessTool['validate']
}

export interface HbsHarnessToolExecutionRequest {
  readonly async?: boolean
  readonly capabilityId: string
  readonly toolName: string
  readonly sessionId: string
  readonly turnId: string
  readonly modelTurn: number
  readonly callId: string
  readonly parentCallId?: string
  /** Stable only within the exact bound HBS turn. */
  readonly invocationId: string
  readonly arguments: JsonObject
  readonly signal: AbortSignal
  readonly releaseReadLock?: HarnessToolExecutionContext['releaseReadLock']
  readonly waitForUser?: HarnessToolExecutionContext['waitForUser']
  readonly reportTargetState?: HarnessToolExecutionContext['reportTargetState']
  readonly reportProgress?: HarnessToolExecutionContext['reportProgress']
  readonly invokeTool?: HarnessToolExecutionContext['invokeTool']
  readonly availableToolNames?: HarnessToolExecutionContext['availableToolNames']
}

interface HbsHarnessToolHostOutcomeBase {
  /** Native acknowledgement of every guide, independent of model arguments. */
  readonly guidesDelivered?: boolean
  readonly content: readonly HarnessContentPart[]
  readonly toolSizedImageIndex?: number
  readonly reasonCode?: string
  /** Target-operation facts from the Host; entering a handler does not establish them. */
  readonly executed?: boolean
  readonly targetStarted?: boolean
  /**
   * 只给界面看的附带数据（JSON 字符串）。它进 HarnessToolResult.metadata，
   * 与 content 并排，模型只吃 content，所以它不会进模型上下文。
   */
  readonly displayJson?: string
  /** Original MCP protocol result retained alongside model content, never sent as prompt text. */
  readonly mcpResultJson?: string
  /** Same disclosure projection as model content, retained as data for Host programs. */
  readonly programData?: JsonValue
}

export type HbsHarnessToolHostOutcome =
  | (HbsHarnessToolHostOutcomeBase & Readonly<{
      status: 'completed'
    }>)
  | (HbsHarnessToolHostOutcomeBase & Readonly<{
      status: 'failed'
      retryable: boolean
    }>)
  | (HbsHarnessToolHostOutcomeBase & Readonly<{
      status: 'cancelled'
    }>)
  | (HbsHarnessToolHostOutcomeBase & Readonly<{
      status: 'post_execution_unknown'
    }>)

export interface HbsHarnessToolExecutionPort {
  execute(
    request: Readonly<HbsHarnessToolExecutionRequest>,
  ): HbsHarnessToolHostOutcome | Promise<HbsHarnessToolHostOutcome>
}

export interface CreateHbsHarnessToolResolverOptions {
  readonly sessionId: string
  readonly turnId: string
  readonly registrations: readonly Readonly<HbsHarnessToolRegistration>[]
  readonly executionPort: Readonly<HbsHarnessToolExecutionPort>
}

interface SnapshottedRegistration {
  readonly regexMcp?: HbsHarnessToolRegistration['regexMcp']
  readonly executionKind?: HarnessTool['executionKind']
  readonly capabilityId: string
  readonly displayJson?: string
  readonly definition: Readonly<HarnessToolDefinition>
  readonly concurrency?: 'serial' | 'parallel_safe'
  readonly schemaValidation?: HarnessTool['schemaValidation']
  readonly validate?: HarnessTool['validate']
}

const REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/u
const MAX_REASON_CODE_CHARACTERS = 128

function requireIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value !== value.trim()
    || /[\0\r\n]/u.test(value)
  ) {
    throw new TypeError(`${label} must be a non-empty normalized string.`)
  }
  return value
}

function snapshotRegistration(
  registration: Readonly<HbsHarnessToolRegistration>,
  index: number,
): Readonly<SnapshottedRegistration> {
  if (!registration || typeof registration !== 'object') {
    throw new TypeError(`registrations[${index}] must be an object.`)
  }
  const capabilityId = requireIdentifier(
    registration.capabilityId,
    `registrations[${index}].capabilityId`,
  )
  const definition = registration.definition
  if (!definition || typeof definition !== 'object') {
    throw new TypeError(`registrations[${index}].definition must be an object.`)
  }
  const name = requireIdentifier(definition.name, `registrations[${index}].definition.name`)
  if (definition.description !== undefined && typeof definition.description !== 'string') {
    throw new TypeError(`registrations[${index}].definition.description must be a string.`)
  }
  if (registration.schemaValidation === 'host') {
    if (!isJsonObject(definition.inputSchema) || definition.inputSchema.type !== 'object' || typeof registration.validate !== 'function') {
      throw new TypeError(`Tool ${JSON.stringify(name)} requires an object JSON Schema and a Host validator.`)
    }
  } else {
    if (registration.schemaValidation !== undefined) throw new TypeError(`Tool ${JSON.stringify(name)} has an unknown schema validation owner.`)
    assertObjectJsonSchema(definition.inputSchema)
  }
  const inputSchema = cloneFrozenJsonValue(
    definition.inputSchema as unknown as JsonValue,
  ) as unknown as HarnessToolDefinition['inputSchema']
  const concurrency = registration.concurrency
  if (concurrency !== undefined && concurrency !== 'serial' && concurrency !== 'parallel_safe') {
    throw new TypeError(`registrations[${index}].concurrency is invalid.`)
  }
  const displayJson = projectToolCallDisplayJson(registration.displayJson)
  return Object.freeze({
    capabilityId,
    ...(displayJson ? { displayJson } : {}),
    ...(registration.regexMcp && { regexMcp: Object.freeze({ ...registration.regexMcp }) }),
    ...(registration.executionKind === undefined ? {} : { executionKind: registration.executionKind }),
    definition: Object.freeze({
      name,
      ...(definition.async === undefined ? {} : { async: definition.async }),
      ...(definition.description === undefined ? {} : { description: definition.description }),
      inputSchema,
    }),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(registration.schemaValidation ? { schemaValidation: registration.schemaValidation, validate: registration.validate } : {}),
  })
}

function snapshotRegistrations(
  registrations: readonly Readonly<HbsHarnessToolRegistration>[],
): readonly Readonly<SnapshottedRegistration>[] {
  if (!Array.isArray(registrations)) {
    throw new TypeError('registrations must be an array.')
  }
  const capabilityIds = new Set<string>()
  const toolNames = new Set<string>()
  const snapshot = registrations.map((registration, index) => {
    const entry = snapshotRegistration(registration, index)
    if (capabilityIds.has(entry.capabilityId)) {
      throw new TypeError(`Duplicate HBS capability id: ${entry.capabilityId}`)
    }
    if (toolNames.has(entry.definition.name)) {
      throw new TypeError(`Duplicate Harness tool name: ${entry.definition.name}`)
    }
    capabilityIds.add(entry.capabilityId)
    toolNames.add(entry.definition.name)
    return entry
  })
  return Object.freeze(snapshot)
}

function optionalReasonCode(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return undefined
  if ( value.length <= MAX_REASON_CODE_CHARACTERS && REASON_CODE_PATTERN.test(value)) {
    return value
  }
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/gu, '_')
    .replace(/^[^a-z0-9]+/u, '')
    .slice(0, MAX_REASON_CODE_CHARACTERS)
  return normalized && REASON_CODE_PATTERN.test(normalized) ? normalized : undefined
}

function optionalImageDimension(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError(`${label} must be a positive safe integer.`)
  }
  return value as number
}

function projectPortableContentPart(part: unknown, index: number): HarnessContentPart {
  if (!part || typeof part !== 'object' || Array.isArray(part)) {
    throw new TypeError(`Host tool outcome content[${index}] must be a content part.`)
  }
  const candidate = part as Record<string, unknown>
  if (candidate.type === 'text') {
    if (typeof candidate.text !== 'string') {
      throw new TypeError(`Host tool outcome content[${index}].text must be a string.`)
    }
    return Object.freeze({ type: 'text' as const, text: candidate.text })
  }
  if (candidate.type === 'file') {
    const [decodedFile] = decodeHarnessContent([candidate], 'Host tool outcome content')
    if (!decodedFile || decodedFile.type !== 'file') {
      throw new TypeError(`Host tool outcome content[${index}] has an invalid file part.`)
    }
    return decodedFile
  }
  if (
    candidate.type !== 'image'
    || !candidate.source
    || typeof candidate.source !== 'object'
    || Array.isArray(candidate.source)
  ) {
    throw new TypeError(`Host tool outcome content[${index}] has an unknown content type.`)
  }
  const source = candidate.source as Record<string, unknown>
  let projectedSource: Extract<HarnessContentPart, { type: 'image' }>['source']
  if (source.type === 'base64') {
    if (
      typeof source.mediaType !== 'string'
      || !source.mediaType.trim()
      || typeof source.data !== 'string'
      || !source.data
    ) {
      throw new TypeError(`Host tool outcome content[${index}] has an invalid base64 source.`)
    }
    projectedSource = Object.freeze({
      type: 'base64' as const,
      mediaType: source.mediaType,
      data: source.data,
    })
  } else if (source.type === 'url') {
    if (typeof source.url !== 'string' || !source.url.trim()) {
      throw new TypeError(`Host tool outcome content[${index}] has an invalid URL source.`)
    }
    if (source.mediaType !== undefined && typeof source.mediaType !== 'string') {
      throw new TypeError(`Host tool outcome content[${index}] has an invalid media type.`)
    }
    projectedSource = Object.freeze({
      type: 'url' as const,
      url: source.url,
      ...(source.mediaType === undefined ? {} : { mediaType: source.mediaType }),
    })
  } else {
    throw new TypeError(`Host tool outcome content[${index}] has an unknown image source.`)
  }
  const detail = candidate.detail
  if (
    detail !== undefined
    && detail !== 'auto'
    && detail !== 'low'
    && detail !== 'high'
    && detail !== 'original'
  ) {
    throw new TypeError(`Host tool outcome content[${index}] has an invalid image detail.`)
  }
  if (candidate.name !== undefined && typeof candidate.name !== 'string') {
    throw new TypeError(`Host tool outcome content[${index}] has an invalid image name.`)
  }
  const width = optionalImageDimension(
    candidate.width,
    `Host tool outcome content[${index}].width`,
  )
  const height = optionalImageDimension(
    candidate.height,
    `Host tool outcome content[${index}].height`,
  )
  return Object.freeze({
    type: 'image' as const,
    source: projectedSource,
    ...(detail === undefined ? {} : { detail }),
    ...(candidate.name === undefined ? {} : { name: candidate.name }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  })
}

function projectPortableContent(value: unknown): readonly HarnessContentPart[] {
  if (!Array.isArray(value)) {
    throw new TypeError('Host tool outcome content must be an array.')
  }
  return Object.freeze(value.map(projectPortableContentPart))
}

export function projectHbsHostToolOutcomeToHarnessToolResult(
  outcome: Readonly<HbsHarnessToolHostOutcome>,
): Readonly<HarnessToolResult> {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
    throw new TypeError('Host tool outcome must be an object.')
  }
  const reasonCode = optionalReasonCode(outcome.reasonCode)
  if (outcome.executed !== undefined && typeof outcome.executed !== 'boolean') throw new TypeError('Host tool outcome executed must be a boolean.')
  if (outcome.targetStarted !== undefined && typeof outcome.targetStarted !== 'boolean') throw new TypeError('Host tool outcome targetStarted must be a boolean.')
  const displayJson = projectToolCallDisplayJson(outcome.displayJson)
  if (outcome.mcpResultJson !== undefined && typeof outcome.mcpResultJson !== 'string') throw new TypeError('Retained MCP result must be JSON text.')
  if (outcome.programData !== undefined && !isJsonValue(outcome.programData)) throw new TypeError('Program data must be JSON.')
  const content = projectPortableContent(outcome.content)
  const sized = outcome.toolSizedImageIndex
  const metadataFields = {
    ...(outcome.guidesDelivered === true ? { hbsGuidesDelivered: true } : {}),
    ...(typeof sized === 'number' && content[sized]?.type === 'image' ? { [HARNESS_TOOL_SIZED_IMAGE_INDICES]: [sized] } : {}),
    ...(reasonCode === undefined ? {} : { reasonCode }),
    ...(outcome.executed === undefined ? {} : { executed: outcome.executed }),
    ...(outcome.targetStarted === undefined ? {} : { targetStarted: outcome.targetStarted }),
    ...(displayJson === undefined ? {} : { [TOOL_CALL_DISPLAY_METADATA_KEY]: displayJson }),
    ...(outcome.mcpResultJson === undefined ? {} : { hbsMcpToolResultJson: outcome.mcpResultJson }),
    ...(outcome.programData === undefined ? {} : { hbsProgramData: cloneFrozenJsonValue(outcome.programData) }),
  }
  const metadata = Object.keys(metadataFields).length === 0
    ? undefined
    : Object.freeze(metadataFields)
  if (outcome.status === 'completed') {
    return Object.freeze({
      status: 'completed' as const,
      content,
      ...(metadata === undefined ? {} : { metadata }),
    })
  }
  if (outcome.status === 'failed') {
    if (typeof outcome.retryable !== 'boolean') {
      throw new TypeError('Failed Host tool outcome retryable must be a boolean.')
    }
    return Object.freeze({
      status: 'failed' as const,
      content,
      ...(metadata === undefined ? {} : { metadata }),
      retryable: outcome.retryable,
    })
  }
  if (outcome.status === 'cancelled') {
    return Object.freeze({
      status: 'cancelled' as const,
      content,
      ...(metadata === undefined ? {} : { metadata }),
      retryable: false,
    })
  }
  if (outcome.status === 'post_execution_unknown') {
    return Object.freeze({
      status: 'indeterminate' as const,
      content,
      ...(metadata === undefined ? {} : { metadata }),
      retryable: false,
    })
  }
  throw new TypeError('Host tool outcome has an unknown status.')
}

function createStableInvocationId(input: Readonly<{
  capabilityId: string
  sessionId: string
  turnId: string
  modelTurn: number
  callId: string
}>): string {
  return `hbs-harness-tool-invocation:v1:${JSON.stringify([
    input.sessionId,
    input.turnId,
    input.modelTurn,
    input.callId,
    input.capabilityId,
  ])}`
}

function assertExactResolverBinding(
  context: Readonly<HarnessToolResolverContext>,
  sessionId: string,
  turnId: string,
): void {
  if (
    context.sessionId !== sessionId
    || context.turnId !== turnId
    || context.session.id !== sessionId
  ) {
    throw new Error('Harness tool resolver context does not match its exact HBS turn binding.')
  }
  const turn = context.session.turns.find((candidate) => candidate.id === turnId)
  if (!turn || turn.status !== 'running') {
    throw new Error('Harness tool resolver requires its exact running HBS turn binding.')
  }
}

function assertExactExecutionBinding(
  context: Readonly<HarnessToolExecutionContext>,
  sessionId: string,
  turnId: string,
): void {
  if (context.sessionId !== sessionId || context.turnId !== turnId) {
    throw new Error('Harness tool execution does not match its exact HBS turn binding.')
  }
  if (!Number.isSafeInteger(context.modelTurn) || context.modelTurn < 1) {
    throw new RangeError('Harness tool execution modelTurn must be a positive safe integer.')
  }
  requireIdentifier(context.callId, 'Harness tool execution callId')
}

export function createHbsHarnessToolResolver(
  options: Readonly<CreateHbsHarnessToolResolverOptions>,
): HarnessToolResolver {
  if (!options || typeof options !== 'object') {
    throw new TypeError('HBS Harness tool resolver options must be an object.')
  }
  const sessionId = requireIdentifier(options.sessionId, 'sessionId')
  const turnId = requireIdentifier(options.turnId, 'turnId')
  if (!options.executionPort || typeof options.executionPort.execute !== 'function') {
    throw new TypeError('An HBS Harness tool execution port is required.')
  }
  const registrations = snapshotRegistrations(options.registrations)
  const executions = new Map<string, Promise<Readonly<HarnessToolResult>>>()
  const tools = Object.freeze(registrations.map((registration): Readonly<HarnessTool> => {
    const execute = (
      context: Readonly<HarnessToolExecutionContext>,
    ): Promise<Readonly<HarnessToolResult>> => {
      assertExactExecutionBinding(context, sessionId, turnId)
      const invocationId = createStableInvocationId({
        capabilityId: registration.capabilityId,
        sessionId,
        turnId,
        modelTurn: context.modelTurn,
        callId: context.callId,
      })
      const existing = executions.get(invocationId)
      if (existing) return existing
      const request = Object.freeze({
        capabilityId: registration.capabilityId,
        toolName: registration.definition.name,
        sessionId,
        turnId,
        modelTurn: context.modelTurn,
        callId: context.callId,
        invocationId,
        ...(context.async === undefined ? {} : { async: context.async }),
        ...(context.parentCallId === undefined ? {} : { parentCallId: context.parentCallId }),
        arguments: cloneFrozenJsonValue(context.arguments),
        signal: context.signal,
        ...(context.releaseReadLock && { releaseReadLock: context.releaseReadLock }),
        ...(context.waitForUser ? { waitForUser: context.waitForUser } : {}),
        ...(context.reportTargetState ? { reportTargetState: context.reportTargetState } : {}),
        ...(context.reportProgress ? { reportProgress: context.reportProgress } : {}),
        ...(registration.executionKind === 'orchestration' && context.invokeTool ? { invokeTool: context.invokeTool, availableToolNames: context.availableToolNames } : {}),
      })
      const execution = Promise.resolve()
        .then(() => withApprovalReviewDisplay(request, () => options.executionPort.execute(request)))
        .then(outcome => projectHbsHostToolOutcomeToHarnessToolResult(registration.displayJson
          ? { ...outcome, displayJson: mergeToolCallDisplayJson(registration.displayJson, outcome.displayJson) } : outcome))
      executions.set(invocationId, execution)
      return execution
    }
    return Object.freeze({
      name: registration.definition.name,
      ...(registration.regexMcp && { [regexMcpTarget]: registration.regexMcp }),
      ...(registration.displayJson ? { resultMetadata: Object.freeze({ [TOOL_CALL_DISPLAY_METADATA_KEY]: registration.displayJson }) } : {}),
      ...(registration.definition.async === undefined ? {} : { async: registration.definition.async }),
      ...(registration.definition.description === undefined
        ? {}
        : { description: registration.definition.description }),
      inputSchema: registration.definition.inputSchema,
      ...(registration.executionKind === undefined ? {} : { executionKind: registration.executionKind }),
      ...(registration.schemaValidation ? { schemaValidation: registration.schemaValidation, validate: registration.validate } : {}),
      ...(registration.concurrency === undefined
        ? {}
        : { concurrency: registration.concurrency }),
      execute,
    })
  }))
  return (context) => {
    assertExactResolverBinding(context, sessionId, turnId)
    return tools
  }
}
