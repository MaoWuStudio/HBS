// SPDX-License-Identifier: MPL-2.0
// Stable logical names shared by the workspace editor and the Host. This is a
// presentation default for already admitted tools, never a permission list.
const directTools = new Set([
  'file_read', 'media_read', 'glob_files', 'search_files', 'file_edit', 'file_write', 'apply_patch',
  'run_command', 'task_output', 'write_stdin', 'web_search', 'web_fetch', 'browser',
  'ask_user_question', 'todo_write', 'skills_read',
  'spawn_agent', 'wait_agent', 'wait_for_activity', 'read_task_result',
  'exit_plan_mode', 'request_orchestrator_review',
  'run_code', 'read_program_result', 'wait_for_tools', 'access_tool_catalog', 'access_mcp_service',
])

export function isDefaultDirectTool(logicalName: string): boolean {
  return directTools.has(logicalName)
}

// These are synthesized after leaf selection, or are reserved entry points.
// They cannot be looked up in the very catalog they implement.
const fixedTiming = new Set([
  'apply_patch', 'run_code', 'read_program_result', 'wait_for_tools', 'access_tool_catalog', 'access_mcp_service',
  'exit_plan_mode', 'request_orchestrator_review', 'skills_list',
])

export function canChooseToolTiming(logicalName: string): boolean {
  return !logicalName.startsWith('mcp_') && !fixedTiming.has(logicalName)
}
