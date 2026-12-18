// SPDX-License-Identifier: MPL-2.0
import { projectWindowsCommandSandboxSetupDiagnostics } from '@shared/commands/windowsCommandSandboxDiagnostics'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { readToolCallCommandIsolationFailure } from '@shared/runtime/readback/toolCallDisplay'

/**
 * Formats only the bounded diagnostic facts that are safe to cross the native,
 * Main, Provider, and Renderer boundaries. Raw setup messages and paths never
 * reach this display helper.
 */
export function formatWindowsCommandSandboxSetupDiagnostics(value: unknown): string {
  const diagnostics = projectWindowsCommandSandboxSetupDiagnostics(value)
  if (!diagnostics) return ''

  return [
    diagnostics.windowsErrorCode === undefined
      ? ''
      : `Win32 ${diagnostics.windowsErrorCode}`,
    diagnostics.setupIssueCodes?.length
      ? `setup: ${diagnostics.setupIssueCodes.join(', ')}`
      : '',
  ].filter(Boolean).join(' · ')
}

/** Only an explicit not-started command result can label an operation as unexecuted. */
export function readCommandIsolationFailure(call: ToolCall): string | undefined {
  if (call.name !== 'run_command' && call.name !== 'exec_command' && call.name !== 'shell_command') return undefined
  const displayed = readToolCallCommandIsolationFailure(call.displayJson)
  if (displayed) return formatWindowsCommandSandboxSetupDiagnostics(displayed)
  if (!call.result) return undefined
  const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  try {
    const root: unknown = JSON.parse(call.result)
    if (!record(root)) return undefined
    const candidates: Record<string, unknown>[] = [root]
    if (Array.isArray(root.content)) for (const part of root.content) {
      if (record(part) && part.type === 'text' && typeof part.text === 'string') {
        try { const parsed: unknown = JSON.parse(part.text); if (record(parsed)) candidates.push(parsed) } catch { /* Plain command output is not diagnostic metadata. */ }
      }
    }
    for (const value of [...candidates]) {
      if (record(value.output)) { candidates.push(value.output); if (record(value.output.data)) candidates.push(value.output.data) }
      if (record(value.data)) { candidates.push(value.data); if (record(value.data.data)) candidates.push(value.data.data) }
    }
    for (const value of candidates) {
      const diagnostics = projectWindowsCommandSandboxSetupDiagnostics(value)
      if (value.targetProcessSpawnState === 'not_started' && diagnostics?.setupIssueCodes?.length) return formatWindowsCommandSandboxSetupDiagnostics(diagnostics)
    }
  } catch { /* Historical plain-text results keep their existing presentation. */ }
  return undefined
}
