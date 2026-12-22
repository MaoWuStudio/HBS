// SPDX-License-Identifier: MPL-2.0
import { settingChangeLabel, settingValueText } from '@/features/configuration/settingsChangePresentation'
import type {
  HbsApprovalChoiceView,
  HbsApprovalDetailView,
  HbsApprovalPhase,
  HbsApprovalView,
} from '@hongbaoshu/frontend-api/experimental'
import type {
  HbsToolApprovalDecision,
  HbsToolApprovalRequestedEvent,
  RespondHbsToolApprovalInput,
} from '@shared/permissions/toolApprovals'
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'
import { isSettingValue, type SettingChange } from '@shared/settings/settingsOperations'
import { isApprovalBuiltinToolName } from '@shared/permissions/permissionApprovalSettings'

export type LegacyApprovalTranslator = (
  key: TranslationKey,
  params?: TranslationParams,
) => string

type ApprovalChoiceBinding = Readonly<{
  view: HbsApprovalChoiceView
  labelKey: TranslationKey
  decision: HbsToolApprovalDecision
}>

type ApprovalSubjectSpec = Readonly<{
  labelKey: TranslationKey
  text: string
  format: 'text' | 'code'
}>

type ApprovalDetailSpec = Readonly<{
  id: string
  labelKey: TranslationKey
  text?: string
  textKey?: TranslationKey
  format: 'text' | 'code'
  settingChange?: SettingChange
}>

export interface LegacyApprovalProjection {
  /** Host identity is retained only inside the adapter. */
  readonly hostRequestId: string
  readonly sessionId: string
  readonly publicApprovalId: string
  readonly event: HbsToolApprovalRequestedEvent
  readonly appearanceHint: HbsApprovalView['appearanceHint']
  readonly titleKey: TranslationKey
  readonly titleParams?: TranslationParams
  readonly descriptionKey: TranslationKey
  readonly subject: ApprovalSubjectSpec
  readonly details: readonly ApprovalDetailSpec[]
  readonly warningKeys: readonly TranslationKey[]
  readonly choices: readonly ApprovalChoiceBinding[]
}

export type LegacyApprovalResponseResolution =
  | Readonly<{
      ok: true
      input: RespondHbsToolApprovalInput
    }>
  | Readonly<{
      ok: false
      code: 'invalid_input' | 'not_found'
      message: string
    }>

type OpaqueIdFactory = () => string

function isRecord(value: unknown): value is Record<string, unknown> {
  try {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  } catch {
    return false
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * The preload bridge is trusted, but it is still an IPC boundary. Narrow the
 * fields this projection consumes instead of letting malformed objects reach
 * the public frontend contract.
 */
export function decodeLegacyApprovalRequestedEvent(
  value: unknown,
): HbsToolApprovalRequestedEvent | null {
  if (
    !isRecord(value)
    || value.schemaVersion !== 2
    || !nonEmptyString(value.requestId)
    || !nonEmptyString(value.sessionId)
    || !nonEmptyString(value.expiresAt)
  ) return null

  if (value.requestKind === 'image_transfer') {
    if (value.toolName !== 'transfer_image' || !nonEmptyString(value.turnId) || value.principalKind !== 'root-agent'
      || value.principalId !== 'root-agent:main' || !nonEmptyString(value.source) || !nonEmptyString(value.destination)
      || !nonEmptyString(value.purpose)) return null
    return value as unknown as HbsToolApprovalRequestedEvent
  }
  if (value.requestKind === 'session_history_read') {
    if (value.toolName !== 'read_session_history' || !nonEmptyString(value.turnId) || value.principalKind !== 'root-agent' || value.principalId !== 'root-agent:main'
        || !Array.isArray(value.workspaces) || !value.workspaces.length || !value.workspaces.every((entry) => typeof entry === 'string')) return null
    return value as unknown as HbsToolApprovalRequestedEvent
  }
  if (value.requestKind === 'builtin_tool') {
    if (!isApprovalBuiltinToolName(value.toolName) || !isRecord(value.arguments) || !nonEmptyString(value.turnId)
      || value.principalKind !== 'root-agent' || value.principalId !== 'root-agent:main') return null
    if (value.allowSessionRemember !== undefined && typeof value.allowSessionRemember !== 'boolean') return null
    if (
      value.sessionRememberKind !== undefined
      && value.sessionRememberKind !== 'domain'
      && value.sessionRememberKind !== 'directory'
      && value.sessionRememberKind !== 'window'
    ) return null
    if (value.sessionRememberTarget !== undefined && !nonEmptyString(value.sessionRememberTarget)) return null
    const allowSessionRemember = value.allowSessionRemember === true
      && (
        value.sessionRememberKind === 'domain'
        || value.sessionRememberKind === 'directory'
        || value.sessionRememberKind === 'window'
      )
    return {
      schemaVersion: 2,
      requestKind: 'builtin_tool',
      toolName: value.toolName,
      arguments: value.arguments,
      requestId: value.requestId,
      sessionId: value.sessionId,
      turnId: value.turnId,
      expiresAt: value.expiresAt,
      principalKind: 'root-agent',
      principalId: 'root-agent:main',
      ...(allowSessionRemember ? {
        allowSessionRemember: true,
        sessionRememberKind: value.sessionRememberKind,
        ...(nonEmptyString(value.sessionRememberTarget) ? { sessionRememberTarget: value.sessionRememberTarget } : {}),
      } : {}),
    }
  }
  if (value.requestKind === 'file_operations') {
    if (value.toolName !== 'file_move' && value.toolName !== 'file_delete' || !nonEmptyString(value.turnId) || value.principalKind !== 'root-agent' || value.principalId !== 'root-agent:main'
        || !Array.isArray(value.items) || !value.items.length || !value.items.every((item) => isRecord(item) && nonEmptyString(item.path) && nonEmptyString(item.revision)
          && (item.kind === 'file' || item.kind === 'directory') && ['move', 'rename', 'delete'].includes(String(item.operation)) && (item.destinationPath === undefined || nonEmptyString(item.destinationPath)))) return null
    return value as unknown as HbsToolApprovalRequestedEvent
  }
  if (value.requestKind === 'settings_change') {
    if (value.toolName !== 'update_settings' || !nonEmptyString(value.turnId)
        || value.principalKind !== 'root-agent' || value.principalId !== 'root-agent:main'
        || !Array.isArray(value.changes) || !value.changes.length
        || !value.changes.every((change) => isRecord(change) && nonEmptyString(change.key) && nonEmptyString(change.label)
          && isSettingValue(change.before) && isSettingValue(change.after))) return null
    return value as unknown as HbsToolApprovalRequestedEvent
  }

  if (value.requestKind === 'mcp_tool_call') {
    if (
      value.toolName !== 'mcp_tool_call'
      || !nonEmptyString(value.serverId)
      || !nonEmptyString(value.serverName)
      || !nonEmptyString(value.mcpToolName)
      || (value.toolDescription !== undefined && typeof value.toolDescription !== 'string')
      || !isRecord(value.arguments)
      || (value.approvalMode !== 'auto'
        && value.approvalMode !== 'prompt'
        && value.approvalMode !== 'writes')
      || typeof value.allowSessionRemember !== 'boolean'
      || typeof value.allowPersistentApproval !== 'boolean'
    ) return null
    return value as unknown as HbsToolApprovalRequestedEvent
  }

  if (
    value.requestKind !== 'full_access'
    && value.requestKind !== 'exec_policy'
  ) return null
  if (
    value.toolName !== 'run_command'
    || !nonEmptyString(value.command)
    || !nonEmptyString(value.canonicalWorkdir)
    || !nonEmptyString(value.justification)
    || typeof value.workdirOutsideWorkspace !== 'boolean'
    || (
      value.proposedExecPolicyAmendment !== undefined
      && (
        !Array.isArray(value.proposedExecPolicyAmendment)
        || !value.proposedExecPolicyAmendment.every(nonEmptyString)
      )
    )
  ) return null

  return value as unknown as HbsToolApprovalRequestedEvent
}

function choice(
  createOpaqueId: OpaqueIdFactory,
  translator: LegacyApprovalTranslator,
  input: Readonly<{
    labelKey: TranslationKey
    decision: HbsToolApprovalDecision
    tone: HbsApprovalChoiceView['tone']
    selection?: HbsApprovalChoiceView['selection']
  }>,
): ApprovalChoiceBinding {
  return Object.freeze({
    view: Object.freeze({
      id: createOpaqueId(),
      label: translator(input.labelKey),
      tone: input.tone,
      selection: input.selection ?? 'none',
    }),
    labelKey: input.labelKey,
    decision: input.decision,
  })
}

function detail(
  createOpaqueId: OpaqueIdFactory,
  labelKey: TranslationKey,
  text: string,
  format: HbsApprovalDetailView['format'] = 'text',
): ApprovalDetailSpec {
  return Object.freeze({
    id: createOpaqueId(),
    labelKey,
    text,
    format,
  })
}

function translatedDetail(
  createOpaqueId: OpaqueIdFactory,
  labelKey: TranslationKey,
  textKey: TranslationKey,
): ApprovalDetailSpec {
  return Object.freeze({
    id: createOpaqueId(),
    labelKey,
    textKey,
    format: 'text',
  })
}

function commandDetails(
  event: Extract<
    HbsToolApprovalRequestedEvent,
    { requestKind: 'full_access' | 'exec_policy' }
  >,
  createOpaqueId: OpaqueIdFactory,
): readonly ApprovalDetailSpec[] {
  const details: ApprovalDetailSpec[] = [
    detail(
      createOpaqueId,
      'permissions.approval.workdir',
      event.canonicalWorkdir,
      'code',
    ),
    detail(
      createOpaqueId,
      'permissions.approval.justification',
      event.justification,
    ),
  ]
  return Object.freeze(details)
}

function commandChoices(
  event: Extract<
    HbsToolApprovalRequestedEvent,
    { requestKind: 'full_access' | 'exec_policy' }
  >,
  createOpaqueId: OpaqueIdFactory,
  translator: LegacyApprovalTranslator,
): readonly ApprovalChoiceBinding[] {
  const choices: ApprovalChoiceBinding[] = []
  if (
    event.requestKind === 'exec_policy'
    && event.proposedExecPolicyAmendment
    && event.proposedExecPolicyAmendment.length > 0
  ) {
    choices.push(choice(createOpaqueId, translator, {
      labelKey: 'permissions.approval.mcp.allowAlways',
      decision: 'allow_always',
      tone: 'neutral',
    }))
  }
  choices.push(
    choice(createOpaqueId, translator, {
      labelKey: 'permissions.approval.reject',
      decision: 'reject',
      tone: 'danger',
    }),
    choice(createOpaqueId, translator, {
      labelKey: 'permissions.approval.allowOnce',
      decision: 'allow_once',
      tone: 'primary',
    }),
  )
  return Object.freeze(choices)
}

function safeJson(value: Readonly<Record<string, unknown>>): string | null {
  try {
    const serialized = JSON.stringify(value, null, 2)
    return typeof serialized === 'string' ? serialized : null
  } catch {
    return null
  }
}

export function createLegacyApprovalProjection(input: Readonly<{
  event: HbsToolApprovalRequestedEvent
  translator: LegacyApprovalTranslator
  createOpaqueId: OpaqueIdFactory
}>): LegacyApprovalProjection {
  const { event, translator, createOpaqueId } = input
  const publicApprovalId = createOpaqueId()
  if (event.requestKind === 'image_transfer') {
    return Object.freeze({
      hostRequestId: event.requestId, sessionId: event.sessionId, publicApprovalId, event, appearanceHint: 'other',
      titleKey: 'image.transfer.title', descriptionKey: 'image.transfer.description',
      subject: Object.freeze({ labelKey: 'image.transfer.destination', text: event.destination, format: 'text' }),
      details: Object.freeze([detail(createOpaqueId, 'image.transfer.source', event.source),
        detail(createOpaqueId, 'image.transfer.use', event.purpose)]),
      warningKeys: Object.freeze([]), choices: Object.freeze([
        choice(createOpaqueId, translator, { labelKey: 'permissions.approval.reject', decision: 'reject', tone: 'danger' }),
        choice(createOpaqueId, translator, { labelKey: 'image.transfer.persist', decision: 'allow_always', tone: 'neutral' }),
        choice(createOpaqueId, translator, { labelKey: 'image.transfer.task', decision: 'grant_for_session', tone: 'neutral' }),
        choice(createOpaqueId, translator, { labelKey: 'permissions.approval.allowOnce', decision: 'allow_once', tone: 'primary' }),
      ]),
    })
  }
  if (event.requestKind === 'builtin_tool') {
    const isUacElevation = event.arguments.uacElevationPrompt === true
    const canRememberForSession = event.allowSessionRemember === true
      && (
        event.sessionRememberKind === 'domain'
        || event.sessionRememberKind === 'directory'
        || event.sessionRememberKind === 'window'
      )
    const choices: ApprovalChoiceBinding[] = isUacElevation
      ? [
          ...(canRememberForSession
            ? [
                choice(createOpaqueId, translator, {
                  labelKey: 'permissions.operation.allowUacElevationForSession',
                  decision: 'grant_for_session',
                  tone: 'primary',
                }),
                choice(createOpaqueId, translator, {
                  labelKey: 'permissions.operation.allowUacElevationOnce',
                  decision: 'allow_once',
                  tone: 'neutral',
                }),
              ]
            : [
                choice(createOpaqueId, translator, {
                  labelKey: 'permissions.operation.allowUacElevationOnce',
                  decision: 'allow_once',
                  tone: 'primary',
                }),
              ]),
          choice(createOpaqueId, translator, { labelKey: 'permissions.approval.reject', decision: 'reject', tone: 'danger' }),
        ]
      : [
          ...(canRememberForSession
            ? [choice(createOpaqueId, translator, {
                labelKey: event.sessionRememberKind === 'domain'
                  ? 'permissions.operation.allowDomainForSession'
                  : event.sessionRememberKind === 'window'
                    ? 'permissions.operation.allowWindowForSession'
                    : 'permissions.operation.allowFolderForSession',
                decision: 'grant_for_session',
                tone: 'neutral',
              })]
            : []),
          choice(createOpaqueId, translator, { labelKey: 'permissions.approval.reject', decision: 'reject', tone: 'danger' }),
          choice(createOpaqueId, translator, { labelKey: 'permissions.approval.allowOnce', decision: 'allow_once', tone: 'primary' }),
        ]
    const details: ApprovalDetailSpec[] = [
      ...(canRememberForSession && event.sessionRememberTarget
        ? [detail(
            createOpaqueId,
            event.sessionRememberKind === 'domain'
              ? 'permissions.operation.targetSite'
              : event.sessionRememberKind === 'window'
                ? 'permissions.operation.targetWindow'
                : 'permissions.operation.targetFolder',
            event.sessionRememberTarget,
            'code',
          )]
        : []),
      detail(createOpaqueId, 'permissions.operation.arguments', JSON.stringify(event.arguments, null, 2)),
    ]
    return Object.freeze({
      hostRequestId: event.requestId, sessionId: event.sessionId, publicApprovalId, event, appearanceHint: 'other',
      titleKey: isUacElevation ? 'permissions.operation.uacElevationTitle' : 'permissions.operation.title',
      descriptionKey: isUacElevation ? 'permissions.operation.uacElevationDescription' : 'permissions.operation.description',
      subject: Object.freeze({ labelKey: 'permissions.operation.tool', text: event.toolName, format: 'code' }),
      details: Object.freeze(details),
      warningKeys: Object.freeze([]),
      choices: Object.freeze(choices),
    })
  }
  if (event.requestKind === 'file_operations') {
    return Object.freeze({
      hostRequestId: event.requestId, sessionId: event.sessionId, publicApprovalId, event, appearanceHint: 'other',
      titleKey: event.toolName === 'file_delete' ? 'files.batch.deleteApproval' : 'files.batch.moveApproval',
      titleParams: { count: event.items.length, moved: event.items.filter((item) => item.operation === 'move').length, renamed: event.items.filter((item) => item.operation === 'rename').length },
      descriptionKey: event.toolName === 'file_delete' ? 'files.batch.deleteDescription' : 'files.batch.moveDescription',
      subject: Object.freeze({ labelKey: 'files.batch.targets', text: translator('files.batch.count', { count: event.items.length }), format: 'text' }),
      details: Object.freeze(event.items.map((item) => detail(createOpaqueId, 'files.batch.path', item.destinationPath ? `${item.path} → ${item.destinationPath}` : item.path))),
      warningKeys: Object.freeze([]), choices: Object.freeze([
        choice(createOpaqueId, translator, { labelKey: 'permissions.approval.reject', decision: 'reject', tone: 'danger' }),
        choice(createOpaqueId, translator, { labelKey: 'files.batch.confirm', decision: 'allow_once', tone: 'primary' }),
      ]),
    })
  }

  if (event.requestKind === 'session_history_read') {
    return Object.freeze({
      hostRequestId: event.requestId, sessionId: event.sessionId, publicApprovalId, event, appearanceHint: 'other',
      titleKey: 'resources.history.approvalTitle', descriptionKey: 'resources.history.approvalDescription',
      subject: Object.freeze({ labelKey: 'resources.history.workspaces', text: event.workspaces.map((path) => path || translator('resources.history.unbound')).join('\n'), format: 'text' }),
      details: Object.freeze([]), warningKeys: Object.freeze([]),
      choices: Object.freeze([
        choice(createOpaqueId, translator, { labelKey: 'permissions.approval.reject', decision: 'reject', tone: 'danger' }),
        choice(createOpaqueId, translator, { labelKey: 'permissions.approval.allowOnce', decision: 'allow_once', tone: 'primary' }),
      ]),
    })
  }
  if (event.requestKind === 'settings_change') {
    return Object.freeze({
      hostRequestId: event.requestId, sessionId: event.sessionId, publicApprovalId, event, appearanceHint: 'other',
      titleKey: 'settings.change.title', descriptionKey: 'settings.change.description',
      subject: Object.freeze({ labelKey: 'settings.change.subject', text: event.changes.map((change) => settingChangeLabel(change, translator)).join(' · '), format: 'text' }),
      details: Object.freeze(event.changes.map((change) => Object.freeze({ id: createOpaqueId(), labelKey: 'settings.change.value' as const, format: 'text' as const, settingChange: change }))),
      warningKeys: Object.freeze(event.changes.some((change) => change.key.startsWith('userProfile.')) ? ['settings.change.profileWarning' as const] : []),
      choices: Object.freeze([
        choice(createOpaqueId, translator, { labelKey: 'permissions.approval.reject', decision: 'reject', tone: 'danger' }),
        choice(createOpaqueId, translator, { labelKey: 'settings.change.approve', decision: 'allow_once', tone: 'primary' }),
      ]),
    })
  }

  if (event.requestKind === 'mcp_tool_call') {
    const serializedArguments = safeJson(event.arguments)
    const argumentsUnavailable = serializedArguments === null
    const choices: ApprovalChoiceBinding[] = []
    if (!argumentsUnavailable && event.allowPersistentApproval) {
      choices.push(choice(createOpaqueId, translator, {
        labelKey: 'permissions.approval.mcp.allowAlways',
        decision: 'allow_always',
        tone: 'neutral',
      }))
    }
    if (!argumentsUnavailable && event.allowSessionRemember) {
      choices.push(choice(createOpaqueId, translator, {
        labelKey: 'permissions.approval.mcp.allowSession',
        decision: 'grant_for_session',
        tone: 'neutral',
      }))
    }
    choices.push(choice(createOpaqueId, translator, {
      labelKey: 'permissions.approval.reject',
      decision: 'reject',
      tone: 'danger',
    }))
    if (!argumentsUnavailable) {
      choices.push(choice(createOpaqueId, translator, {
        labelKey: 'permissions.approval.allowOnce',
        decision: 'allow_once',
        tone: 'primary',
      }))
    }

    return Object.freeze({
      hostRequestId: event.requestId,
      sessionId: event.sessionId,
      publicApprovalId,
      event,
      appearanceHint: 'external_tool',
      titleKey: 'permissions.approval.mcp.title',
      descriptionKey: 'permissions.approval.mcp.subtitle',
      subject: Object.freeze({
        labelKey: 'permissions.approval.mcp.server',
        text: serializedArguments === null
          ? `${event.serverName}/${event.mcpToolName}`
          : `${event.serverName}/${event.mcpToolName}\n${serializedArguments}`,
        format: 'code',
      }),
      details: Object.freeze([
        ...(event.toolDescription
          ? [detail(
              createOpaqueId,
              'permissions.approval.mcp.description',
              event.toolDescription,
            )]
          : []),
      ]),
      warningKeys: Object.freeze([
        'permissions.approval.mcp.warning' as TranslationKey,
        ...(argumentsUnavailable
          ? ['permissions.approval.mcp.argumentsUnavailable' as TranslationKey]
          : []),
      ]),
      choices: Object.freeze(choices),
    })
  }

  const choices = commandChoices(event, createOpaqueId, translator)
  const warningKeys: TranslationKey[] = []
  if (event.workdirOutsideWorkspace) {
    warningKeys.push('permissions.approval.externalWorkdir')
  }
  warningKeys.push('permissions.approval.warning')

  return Object.freeze({
    hostRequestId: event.requestId,
    sessionId: event.sessionId,
    publicApprovalId,
    event,
    appearanceHint: 'command',
    titleKey: 'permissions.approval.title',
    descriptionKey: 'permissions.approval.subtitle',
    subject: Object.freeze({
      labelKey: 'permissions.approval.command',
      text: event.command,
      format: 'code',
    }),
    details: commandDetails(event, createOpaqueId),
    warningKeys: Object.freeze(warningKeys),
    choices,
  })
}

export function presentLegacyApprovalProjection(
  projection: LegacyApprovalProjection,
  translator: LegacyApprovalTranslator,
  phase: HbsApprovalPhase,
): HbsApprovalView {

  return Object.freeze({
    id: projection.publicApprovalId,
    sessionId: projection.sessionId,
    phase,
    appearanceHint: projection.appearanceHint,
    title: translator(projection.titleKey, projection.titleParams),
    description: translator(projection.descriptionKey),
    subject: Object.freeze({
      label: translator(projection.subject.labelKey),
      text: projection.event.requestKind === 'file_operations' ? translator('files.batch.count', { count: projection.event.items.length })
        : projection.event.requestKind === 'settings_change' ? projection.event.changes.map((change) => settingChangeLabel(change, translator)).join(' · ')
          : projection.event.requestKind === 'session_history_read' ? projection.event.workspaces.map((path) => path || translator('resources.history.unbound')).join('\n')
            : projection.subject.text,
      format: projection.subject.format,
    }),
    details: Object.freeze(projection.details.map((item) => Object.freeze({
      id: item.id,
      label: item.settingChange ? settingChangeLabel(item.settingChange, translator) : translator(item.labelKey),
      text: item.settingChange
        ? `${translator('settings.change.before')}: ${settingValueText(item.settingChange.key, item.settingChange.before, translator, item.settingChange.beforeLabel)}\n${translator('settings.change.after')}: ${settingValueText(item.settingChange.key, item.settingChange.after, translator, item.settingChange.afterLabel)}`
        : item.textKey ? translator(item.textKey) : item.text ?? '',
      format: item.format,
    }))),
    warnings: Object.freeze(projection.warningKeys.map((key) => translator(key))),
    choices: Object.freeze(projection.choices.map((binding) => Object.freeze({
      ...binding.view,
      label: translator(binding.labelKey),
    }))),
  })
}

export function resolveLegacyApprovalResponse(
  projection: LegacyApprovalProjection,
  rawInput: unknown,
): LegacyApprovalResponseResolution {
  if (!isRecord(rawInput)) {
    return Object.freeze({
      ok: false,
      code: 'invalid_input',
      message: 'The approval choice must be an object.',
    })
  }
  let approvalId: unknown
  try {
    approvalId = rawInput.approvalId
  } catch {
    return Object.freeze({
      ok: false,
      code: 'invalid_input',
      message: 'The approval request identifier is invalid.',
    })
  }
  if (!nonEmptyString(approvalId)) {
    return Object.freeze({
      ok: false,
      code: 'invalid_input',
      message: 'The approval request identifier is invalid.',
    })
  }
  if (approvalId !== projection.publicApprovalId) {
    return Object.freeze({
      ok: false,
      code: 'not_found',
      message: 'The approval request is no longer current.',
    })
  }
  let choiceId: unknown
  try {
    choiceId = rawInput.choiceId
  } catch {
    return Object.freeze({
      ok: false,
      code: 'invalid_input',
      message: 'Choose one of the offered approval actions.',
    })
  }
  if (!nonEmptyString(choiceId)) {
    return Object.freeze({
      ok: false,
      code: 'invalid_input',
      message: 'Choose one of the offered approval actions.',
    })
  }
  const choiceBinding = projection.choices.find((item) => item.view.id === choiceId)
  if (!choiceBinding) {
    return Object.freeze({
      ok: false,
      code: 'invalid_input',
      message: 'The selected approval action is not offered.',
    })
  }

  try {
    if (rawInput.selectedItemIds !== undefined) return Object.freeze({
      ok: false, code: 'invalid_input', message: 'This approval action does not accept checklist selections.',
    })
  } catch {
    return Object.freeze({ ok: false, code: 'invalid_input', message: 'Invalid approval input.' })
  }
  return Object.freeze({ ok: true, input: Object.freeze({
    requestId: projection.hostRequestId, decision: choiceBinding.decision,
  }) })
}
