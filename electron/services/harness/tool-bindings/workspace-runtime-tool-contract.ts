// SPDX-License-Identifier: MPL-2.0
import { COMPUTER_USE_TOOL_NAMES } from '@shared/computer-use/computerUseTools'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import { CLARIFICATION_TOOL_NAME } from '@shared/tools/clarification'

/**
 * Exact built-in tool names for which HBS currently owns a Harness Core Host adapter.
 * Keep this list beside the adapter contract so UI/catalog projections cannot drift.
 */
export const HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES = Object.freeze([
  'browser',
  'present_browser',
  ...COMPUTER_USE_TOOL_NAMES,
  'deliver_artifact',
  'generate_image',
  'generate_video',
  'generate_audio',
  'generate_3d',
  'transcribe_media',
  'file_read',
  'view_image',
  'live_watch',
  'media_read',
  'extract_keyframes',
  'file_write',
  'file_edit',
  'file_move',
  'file_delete',
  'glob_files',
  'search_files',
  'web_search',
  'web_fetch',
  'run_command',
  CLARIFICATION_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  'task_output',
] as const)

export type HbsHarnessWorkspaceRuntimeToolName =
  typeof HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES[number]
