// SPDX-License-Identifier: MPL-2.0
import type { ChatParams, TurnIntent } from './types'
import { CLARIFICATION_TOOL_NAME } from '@shared/tools/clarification'
import {
  getCanonicalToolRegistryEntry,
  resolveCanonicalToolWireName,
} from '@shared/tools/canonicalToolRegistry'
import { createNativeBuiltinRuntimeToolName } from '@shared/commands/nativeRuntimeToolNameContract'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import {
  createShellCommandHostTransportGuidance,
  type ShellCommandHostTransportProfile,
} from '@shared/commands/shellCommandContract'
import { selectDirectApiHostImplementedRuntimeCapabilities } from './direct-api-host-tools/runtime-capability-exposure'

type DirectApiToolLoopGuidanceIntent = TurnIntent | 'legacy_visible_tools'

export interface DirectApiToolLoopGuidanceOptions {
  modelTurnLimit?: number
  executionLimit?: number
  exposedRuntimeToolNames?: readonly string[]
}

export const NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT = {
  fileWrite: getCanonicalToolRegistryEntry('file_write')?.wireName
    ?? createNativeBuiltinRuntimeToolName('write'),
  fileEdit: getCanonicalToolRegistryEntry('file_edit')?.wireName
    ?? createNativeBuiltinRuntimeToolName('edit'),
  fileMove: getCanonicalToolRegistryEntry('file_move')?.wireName
    ?? createNativeBuiltinRuntimeToolName('move'),
fileDelete: getCanonicalToolRegistryEntry('file_delete')?.wireName
    ?? createNativeBuiltinRuntimeToolName('trash_files'),
  runCommand: getCanonicalToolRegistryEntry('run_command')?.wireName
    ?? createNativeBuiltinRuntimeToolName('shell_command'),
  askUserQuestion: createNativeBuiltinRuntimeToolName('ask_user_question'),
} as const

export function projectDirectApiProviderToolNamesForPrompt(
  params: Pick<ChatParams, 'allowedTools' | 'capabilityEntries'>,
): string[] {
  const capabilities = selectDirectApiHostImplementedRuntimeCapabilities(
    params.capabilityEntries,
    params.allowedTools,
  )
    .sort((left, right) => {
      if (left.name !== right.name) return left.name < right.name ? -1 : 1
      if (left.id !== right.id) return left.id < right.id ? -1 : 1
      return 0
    })
  const claimed = new Set<string>()
  const names: string[] = []
  for (const capability of capabilities) {
    const canonical = getCanonicalToolRegistryEntry(capability.name)
    if (!canonical || canonical.exposure !== 'model-visible' || canonical.schema === null) continue
    if (claimed.has(canonical.wireName)) continue
    claimed.add(canonical.wireName)
    names.push(canonical.wireName)
  }
  for (const allowedTool of params.allowedTools ?? []) {
    if (allowedTool !== TODO_WRITE_TOOL_NAME) continue
    const canonical = getCanonicalToolRegistryEntry(allowedTool)
    if (!canonical || canonical.exposure !== 'model-visible' || canonical.schema === null) continue
    if (claimed.has(canonical.wireName)) continue
    claimed.add(canonical.wireName)
    names.push(canonical.wireName)
  }
  return names
}

function buildDirectApiToolLoopCommonGuidance(options: DirectApiToolLoopGuidanceOptions) {
  const budgetGuidance = options.modelTurnLimit !== undefined && options.executionLimit !== undefined
    ? `Tool loop budget: at most ${options.modelTurnLimit} model turns and ${options.executionLimit} actual tool executions for this response.`
    : options.modelTurnLimit !== undefined
      ? `Tool loop budget: at most ${options.modelTurnLimit} model turns for this response.`
      : options.executionLimit !== undefined
        ? `Tool loop budget: at most ${options.executionLimit} actual tool executions for this response.`
        : undefined
  return [
    '[HongBaoShu Native Tool Guidance]',
    ...(budgetGuidance ? [budgetGuidance] : []),
    'Call only tools present in current schemas or the run_tool_script catalog; never assume unadvertised capabilities. Do not claim observations or completion without returned tool evidence.',
    'Continue until the user request is fully handled when feasible; if blocked, state the blocker and remaining work.',
  ]
}

function buildNativeTodoGuidance() {
  return [
    '[HongBaoShu Todo Guidance]',
    `Use ${TODO_WRITE_TOOL_NAME} selectively for genuinely complex, multi-phase, ambiguous, or long-horizon work where tracking checkpoints clarifies execution. Skip it for straightforward tasks—even when they involve several clear steps—and do not pad routine work with filler items.`,
    `Always batch ${TODO_WRITE_TOOL_NAME} in the same response with a substantive read, search, edit, or command call instead of emitting checklist-only turns, and skip a separate final checklist-only turn once verification is complete. Keep at most one item in_progress at a time; when multiple items finish in a single pass, mark them completed together in one update.`,
    'Only mark an item completed when it is fully accomplished. If tests fail, the implementation is partial, or an error or unresolved dependency remains, keep the item in_progress or pending.',
  ]
}

function buildToolProgressGuidance(hasRunToolScript: boolean) {
  return [
    '[HBS Tool Progress Guidance]',
    [
      'Batch independent calls in one turn; wait for dependent results instead of guessing arguments.',
      ...(hasRunToolScript ? ['Use run_tool_script for deterministic pagination, filtering and aggregation.'] : []),
    ].join(' '),
    'Judge progress from actual tool arguments/results (inspect nonzero exits or incomplete results before claiming success), reuse prior results unless polling changing state or repeating by user request, and observe unknown side effects before retrying.',
  ]
}

function buildNativeFileToolGuidance(hasExposedRuntimeTool: (logicalName: string) => boolean) {
  const {
    fileWrite,
    fileEdit,
    fileMove,
    fileDelete,
    runCommand,
  } = NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT
  const visibleStructuredMutationTools = [
    ['file_write', fileWrite],
    ['file_edit', fileEdit],
    ['file_move', fileMove],
    ['file_delete', fileDelete],
  ] as const
  const visibleWireNames = visibleStructuredMutationTools
    .filter(([logicalName]) => hasExposedRuntimeTool(logicalName))
    .map(([, wireName]) => wireName)
  const guidance = [
    '[HongBaoShu File Tool Guidance]',
    visibleWireNames.length > 0
      ? `Structured workspace mutation tools: ${visibleWireNames.join(', ')}; exposure does not grant authority.`
      : 'No structured workspace mutation tool is visible in this request.',
  ]
  guidance.push(
    'Follow current schemas for arguments and observation requirements, and repair recoverable errors on the same structured tool.',
    ...(hasExposedRuntimeTool('file_write') || hasExposedRuntimeTool('file_edit')
      ? ['Completed write/edit calls are already byte-verified on disk by the Host (verified: true); do not re-read modified files afterward solely to confirm the write landed.']
      : []),
  )
  if (visibleWireNames.length) {
    guidance.push('Prefer the available structured file tools for repository source, docs, and project files.')
  }
  if (!hasExposedRuntimeTool('run_command')) {
    guidance.push('Keep workspace mutations on the available structured tools. If blocked, report the tool-surface or authority mismatch without a shell workaround.')
  } else if (visibleWireNames.length) {
    guidance.push(`${runCommand} may generate test inputs or remove temporary build, compilation, and probe artifacts, but never substitute ${runCommand}, PowerShell, cmd, or another shell command when a structured workspace tool is blocked. Instead, report the tool-surface or authority mismatch.`)
  } else {
    guidance.push(`Never substitute ${runCommand}, PowerShell, cmd, or another shell command for workspace file mutations. Instead, report the tool-surface or authority mismatch.`)
  }
  return guidance
}

export function buildNativeInvalidArgumentsGuidance(toolName: string) {
  const {
    fileWrite,
    fileEdit,
    fileMove,
    fileDelete,
  } = NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT
  const guidance = [
    'The tool arguments were not valid JSON, so the tool was not executed.',
    'Retry with a small valid JSON object.',
  ]
  if (toolName === fileWrite) {
    guidance.push(
      `For ${fileWrite} JSON arguments, pass path with either content or source_attachment (and optional create_only).`,
      'Keep the repair on the file-tool argument surface.',
    )
  } else if (toolName === fileEdit) {
    guidance.push(
      `For ${fileEdit} JSON arguments, pass path with a non-empty edits[] of old_string/new_string replacements (with optional replace_all).`,
      `If an edits[].old_string is unknown or stale, observe the target file first, then retry ${fileEdit} with corrected arguments.`,
      'Keep the repair on the file-tool argument surface.',
    )
  } else if (toolName === fileMove) {
    guidance.push(
      `For ${fileMove} JSON arguments, pass items: [{path, destination_path}].`,
      'Keep the repair on the structured file-tool surface; do not use a shell move command.',
    )
  } else if (toolName === fileDelete) {
    guidance.push(
      `For ${fileDelete} JSON arguments, pass paths: [path].`,
      'Keep the repair on the structured recycle-bin tool; do not use shell deletion.',
    )
  }
  return guidance.join(' ')
}

function buildNativeRunCommandGuidance(
  intent: DirectApiToolLoopGuidanceIntent,
  shellCommandTransportProfile?: ShellCommandHostTransportProfile,
) {
  const { runCommand } = NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT
  const usesExecCommandWire = runCommand === 'exec_command'
  const transportGuidance = createShellCommandHostTransportGuidance(
    shellCommandTransportProfile,
    usesExecCommandWire ? { commandFieldName: 'cmd' } : undefined,
  )
  const guidance = [
    '[HongBaoShu Run Command Guidance]',
    `For ${runCommand} requests, call ${runCommand} directly with an exact ${usesExecCommandWire ? 'cmd' : 'command'}. ${transportGuidance}`,
    `If ${runCommand} returns a blocked or unavailable status, report that returned status instead of inventing a fallback, exit code, or output.`,
  ]
  if (intent === 'command_gate_probe') {
    guidance.push(
      `For Runtime gate probes, emit the real ${runCommand} tool_call with the exact ${usesExecCommandWire ? 'cmd' : 'command'} and report the status returned by the Host. Do not assume either success or unavailability in advance.`,
    )
  }
  return guidance
}

function buildNativeAskUserQuestionGuidance() {
  const { askUserQuestion } = NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT
  return [
    '[HongBaoShu Ask User Question Guidance]',
    `When a missing decision or preference would materially change the outcome and available context cannot resolve it, use ${askUserQuestion} to ask in a card. Handle minor reversible details yourself.`,
    'Ask concise questions with distinct options when useful. Rely only on answers actually submitted. Skipped or unanswered questions give no consent, and the card cannot replace Host approval.',
  ]
}

function buildNativeToolSurfaceDiagnosticGuidance() {
  return [
    '[HongBaoShu Tool Surface Diagnostic]',
    'Answer the current tool-surface visibility question directly from the tools visible in this request without calling tools or fabricating command results.',
  ]
}

export function buildDirectApiToolLoopGuidance(
  params?: ChatParams,
  options: DirectApiToolLoopGuidanceOptions = {},
) {
  const guidanceOptions = options
  const guidanceIntent: DirectApiToolLoopGuidanceIntent = params?.turnIntent ?? 'legacy_visible_tools'
  const exposedRuntimeTools = new Set(
    (guidanceOptions.exposedRuntimeToolNames
      ?? selectDirectApiHostImplementedRuntimeCapabilities(
        params?.capabilityEntries,
        params?.allowedTools,
      )
        .map((entry) => entry.name))
      .map(resolveCanonicalToolWireName),
  )
  const hasExposedRuntimeTool = (logicalName: string) => (
    exposedRuntimeTools.has(resolveCanonicalToolWireName(logicalName))
  )
  // Core / MCP tools may be admitted without a built-in runtime capability.
  const hasTools = exposedRuntimeTools.size > 0 || (params?.allowedTools?.length ?? 0) > 0
  const shellCommandTransportProfile = params?.hostShellCommandTransportProfile
  let guidance: string[] = []

  if (guidanceIntent === 'tool_surface_diagnostic') {
    return buildNativeToolSurfaceDiagnosticGuidance().join('\n')
  } else if (guidanceIntent === 'command_execute' || guidanceIntent === 'command_gate_probe') {
    if (hasExposedRuntimeTool('run_command')) {
      guidance = buildNativeRunCommandGuidance(guidanceIntent, shellCommandTransportProfile)
    }
  } else if (guidanceIntent === 'verification_run') {
    if (hasExposedRuntimeTool('run_command')) {
      guidance = buildNativeRunCommandGuidance(guidanceIntent, shellCommandTransportProfile)
    }
  } else if (guidanceIntent === 'package_introspection') {
    if (hasExposedRuntimeTool('run_command')) {
      guidance = buildNativeRunCommandGuidance(guidanceIntent, shellCommandTransportProfile)
    }
  } else if (guidanceIntent === 'read_only_command') {
    if (hasExposedRuntimeTool('run_command')) {
      guidance = buildNativeRunCommandGuidance(guidanceIntent, shellCommandTransportProfile)
    }
  } else if (
    guidanceIntent === 'legacy_visible_tools' && hasTools
  ) {
    guidance = buildDirectApiToolLoopCommonGuidance(guidanceOptions)
    if (hasExposedRuntimeTool('run_command')) {
      guidance.push(...buildNativeRunCommandGuidance(guidanceIntent, shellCommandTransportProfile))
    }
  }

  const structuredFileGuidanceRequired = (
    guidanceIntent === 'file_write_create'
    || guidanceIntent === 'file_edit_modify'
    || hasExposedRuntimeTool('run_command')
    || ['file_write', 'file_edit', 'file_move', 'file_delete']
      .some((toolName) => hasExposedRuntimeTool(toolName))
  )
  if (structuredFileGuidanceRequired) {
    guidance.push(...buildNativeFileToolGuidance(hasExposedRuntimeTool))
  }

  if (hasExposedRuntimeTool(TODO_WRITE_TOOL_NAME)) {
    guidance.push(...buildNativeTodoGuidance())
  }
  if (hasExposedRuntimeTool(CLARIFICATION_TOOL_NAME)) {
    guidance.push(...buildNativeAskUserQuestionGuidance())
  }
  if (hasTools) {
    const hasRunToolScript = hasExposedRuntimeTool('run_code')
      || Boolean(params?.allowedTools?.some((name) => name === 'run_code' || name === 'run_tool_script'))
    guidance.push(...buildToolProgressGuidance(hasRunToolScript))
  }
  return guidance.join('\n')
}
