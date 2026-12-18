// SPDX-License-Identifier: MPL-2.0
/** Stable Host/configuration identities map to names describing the current behavior.
 * Stored preferences and historical receipts retain their identities. This table
 * does not register obsolete model tool names as callable aliases.
 */
const MODEL_NAMES: Readonly<Record<string, string>> = Object.freeze({
  run_command: 'exec_command', task_output: 'control_command',
  file_read: 'read', file_write: 'write', file_edit: 'edit', file_delete: 'trash_files', file_move: 'move',
  glob_files: 'glob', search_files: 'grep',
  new_context: 'compact_context', get_context_remaining: 'get_context_usage',
  send_user_message: 'send_message_to_user_async',
  spawn_agent: 'dispatch_agent_task', wait_agent: 'inspect_agent_tasks',
  run_code: 'run_tool_script', read_program_result: 'read_tool_result', lsp: 'query_lsp',
  update_settings: 'manage_settings', wait_workflow: 'inspect_workflows', schedule_update: 'manage_schedule',
  manage_local_models: 'manage_ollama',
})
const LOGICAL_NAMES = new Map(Object.entries(MODEL_NAMES).map(([logical, wire]) => [wire, logical]))

export function resolveBuiltinToolWireAlias(logicalName: string): string {
  return Object.hasOwn(MODEL_NAMES, logicalName) ? MODEL_NAMES[logicalName]! : logicalName
}

/** Resolve current model names to their existing Host/configuration identities. */
export function resolveBuiltinToolLogicalName(name: string): string {
  return LOGICAL_NAMES.get(name) ?? name
}
