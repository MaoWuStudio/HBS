// SPDX-License-Identifier: MPL-2.0
// The MPL identifier covers HBS contributions. The grammar corresponds to both
// OpenAI Codex (Apache-2.0) and OpenCode (MIT). In HBS, update_hunk requires a
// move or a change. See third_party/{openai-codex,opencode}/SOURCE.md for the
// comparison and notices. The matching grammars do not establish a unique source.
import type { CustomTool } from 'openai/resources/responses/responses'
import { isJsonObject } from '@hongbaoshu/harness-core'

export const APPLY_PATCH_TOOL_NAME = 'apply_patch' as const

// Lark CFG grammar for OpenAI Responses custom freeform tools.
export const APPLY_PATCH_LARK_GRAMMAR = [
  'start: begin_patch hunk+ end_patch',
  'begin_patch: "*** Begin Patch" LF',
  'end_patch: "*** End Patch" LF?',
  '',
  'hunk: add_hunk | delete_hunk | update_hunk',
  'add_hunk: "*** Add File: " filename LF add_line+',
  'delete_hunk: "*** Delete File: " filename LF',
  'update_hunk: "*** Update File: " filename LF (change_move change? | change)',
  '',
  'filename: /(.+)/',
  'add_line: "+" /(.*)/ LF -> line',
  '',
  'change_move: "*** Move to: " filename LF',
  'change: (change_context | change_line)+ eof_line?',
  'change_context: ("@@" | "@@ " /(.+)/) LF',
  'change_line: ("+" | "-" | " ") /(.*)/ LF',
  'eof_line: "*** End of File" LF',
  '',
  '%import common.LF',
].join('\n')

export function buildOpenAIFreeformApplyPatchTool(
  options?: Readonly<{ async?: boolean }>,
): Readonly<CustomTool> {
  return Object.freeze({
    type: 'custom' as const,
    name: APPLY_PATCH_TOOL_NAME,
    ...(options?.async ? { async: true } : {}),
    description: 'Apply workspace file edits using a *** Begin Patch / *** End Patch envelope (Add File, Delete File, Update File + optional Move to). This is a freeform tool: send the raw patch directly without JSON wrapping.',
    format: Object.freeze({
      type: 'grammar' as const,
      syntax: 'lark' as const,
      definition: APPLY_PATCH_LARK_GRAMMAR,
    }),
  })
}

export function extractFreeformApplyPatchInput(
  argumentsJson: string,
  parsedArguments?: Readonly<Record<string, unknown>> | null,
): string | undefined {
  if (parsedArguments && typeof parsedArguments.patch === 'string' && Object.keys(parsedArguments).length === 1) {
    return parsedArguments.patch
  }
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (isJsonObject(parsed) && typeof parsed.patch === 'string' && Object.keys(parsed).length === 1) {
      return parsed.patch
    }
  } catch {
    return undefined
  }
  return undefined
}

export function wrapFreeformApplyPatchArguments(
  input: string,
): Readonly<{ parsedArguments: Readonly<{ patch: string }>; argumentsJson: string }> {
  return Object.freeze({
    parsedArguments: Object.freeze({ patch: input }),
    argumentsJson: JSON.stringify({ patch: input }),
  })
}
