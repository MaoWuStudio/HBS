// SPDX-License-Identifier: MPL-2.0
export const MANAGE_LOCAL_MODELS_TOOL_NAME = 'manage_local_models'
export const MANAGE_LOCAL_MODELS_DESCRIPTION = 'Manage a local Ollama service: status, start_server, pull (poll returned session_id via control_command), load, stop_model, connect (saves channel via configure_provider), verify, or stop_server (only stops a server started by this session). Command actions use the admitted exec_command or control_command.'
export interface LocalModelManagementRequest {
  action: 'status' | 'start_server' | 'pull' | 'load' | 'stop_model' | 'connect' | 'verify' | 'stop_server'
  endpoint: string
  model?: string
  provider?: string
  executable?: string
  modelDirectory?: string
}
export interface LocalModelInfo { name?: string; model?: string; size?: number; digest?: string; sizeVram?: number; expiresAt?: string }
export interface LocalModelInventory {
  status: 'completed'
  endpoint: string
  version?: string
  models: LocalModelInfo[]
  loadedModels: LocalModelInfo[]
  serverOwned: boolean
  serverSessionId?: number
}
export interface LocalModelVerification {
  model: string
  endpoint: string
  harnessCompleted: boolean
  toolCalled: boolean
  toolResultConsumed: boolean
  ok: boolean
}
export function localModelManagementToolParameters() {
  return { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['status', 'start_server', 'pull', 'load', 'stop_model', 'connect', 'verify', 'stop_server'] },
    endpoint: { type: 'string', description: 'Local Ollama root URL, default http://127.0.0.1:11434. Do not include /v1.' },
    model: { type: 'string' }, provider: { type: 'string' }, executable: { type: 'string' }, modelDirectory: { type: 'string' },
  } } as const
}
export function parseLocalModelManagementRequest(value: unknown): LocalModelManagementRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('local_model_arguments_invalid')
  const row = value as Record<string, unknown>, action = row.action
  const fields: Record<string, string[]> = {
    status: [], start_server: ['executable', 'modelDirectory'], pull: ['model', 'executable'], load: ['model'],
    stop_model: ['model'], connect: ['provider', 'model'], verify: ['model'], stop_server: [],
  }
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) || Object.keys(row).some(key => !['action', 'endpoint', ...fields[action]!].includes(key))) throw new Error('local_model_arguments_invalid')
  for (const entry of Object.values(row)) if (typeof entry !== 'string' || !entry.trim() || /[\0\r\n]/.test(entry)) throw new Error('local_model_arguments_invalid')
  if (['pull', 'load', 'stop_model', 'verify'].includes(action) && typeof row.model !== 'string' || action === 'connect' && typeof row.provider !== 'string') throw new Error('local_model_target_required')
  if (typeof row.model === 'string' && row.model.startsWith('-')) throw new Error('local_model_name_invalid')
  return { ...row, endpoint: row.endpoint ?? 'http://127.0.0.1:11434' } as LocalModelManagementRequest
}
