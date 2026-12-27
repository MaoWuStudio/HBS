// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import type { AppConfig } from '../../config/config-store'
import { storedAuxiliarySettings } from '../../config/stored-capability-routes'
import { TRASHED_SESSION_SQL_PREDICATE } from '../../persistence/database/session-read-indexes'

type Kind = NonNullable<ProviderCatalogModel['retainedBy']>[number]

/** Called at refresh boundaries only. Return categories, never conversation
 * content, task payloads or plugin preferences. Candidates are previously
 * authorized targets in this exact pool, keyed by wire ID. */
export function modelDependencies(provider: string, candidates: Map<string, string>, config: AppConfig,
  database: () => Database.Database, secretaryDefault?: unknown) {
  const refs = new Map<string, Set<Kind>>()
  const add = (kind: Kind, model: unknown, channel?: unknown) => {
    if (typeof model !== 'string') return
    const prefix = 'api_' + provider + '::'
    const id = model.startsWith(prefix) ? model.slice(prefix.length) : channel === provider ? model : ''
    if (!candidates.has(id)) return
    const kinds = refs.get(id) ?? new Set<Kind>()
    refs.set(id, kinds.add(kind))
  }
  for (const profile of config.agentProfiles ?? []) add('profile', profile.model, profile.apiProvider)
  add('profile', secretaryDefault)
  const routes = storedAuxiliarySettings(config.auxiliaryRouting)
  for (const target of Object.values(routes.modelTiers ?? {})) add('route', target?.modelId, target?.provider)
  for (const group of routes.groups) for (const target of group.targets) add('route', target.modelId, target.provider)
  for (const binding of [routes.default, ...Object.values(routes.tasks), ...routes.routes ?? [],
    ...Object.values(routes.scopes ?? {}).flatMap(scope => Object.values(scope))]) {
    if (binding?.mode === 'model') add('route', binding.target?.modelId, binding.target?.provider)
  }
  for (const option of [config.voiceSettings?.speechToText, config.voiceSettings?.textToSpeech, config.voiceSettings?.live,
    config.imageGenerationSettings, config.videoGenerationSettings, config.model3dGenerationSettings, config.audioGenerationSettings]) {
    if (!option || !option.execution || option.execution === 'off' || option.execution === 'auto') continue
    const channel = option.channelId ?? option.execution
    if ('videoModel' in option) add('route', option.videoModel, channel)
    add('route', 'model' in option ? option.model : channel === 'google' || channel === 'google-vertex'
      ? 'googleModel' in option && option.googleModel : 'openaiModel' in option && option.openaiModel, channel)
  }
  const db = database()
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all())
  const read = (table: string, sql: string, visit: (row: Record<string, unknown>) => void) => {
    if (!tables.has(table)) return
    for (const row of db.prepare<[], Record<string, unknown>>(sql).iterate()) visit(row)
  }
  const scheduled = tables.has('scheduled_tasks')
    ? "sessions.id IN (SELECT session_id FROM scheduled_tasks WHERE json_valid(document_json) AND json_extract(document_json,'$.status')='active')" : '0'
  read('sessions', `SELECT COALESCE(json_extract(metadata,'$.preferredModelId'), json_extract(metadata,'$.model'),
    json_extract(metadata,'$.agentConfig.model')) AS model, COALESCE(json_extract(metadata,'$.apiProvider'),
    json_extract(metadata,'$.agentConfig.apiProvider')) AS provider, json_extract(metadata,'$.hbsAgentTask.provider') AS taskProvider,
    json_extract(metadata,'$.hbsAgentTask.model') AS taskModel, ${scheduled} AS scheduled
    FROM sessions WHERE json_valid(metadata) AND NOT (${TRASHED_SESSION_SQL_PREDICATE})`, row => {
    add('session', row.model, row.provider)
    if (row.scheduled) add('task', row.model, row.provider)
    add('task', row.taskModel, row.taskProvider)
  })
  for (const [table, column] of [['secretary_sessions', 'profile'], ['secretary_topic_configs', 'document'], ['secretary_specialists', 'document']] as const) {
    read(table, `SELECT json_extract(${column},'$.defaultModel') AS defaultModel,
      json_extract(${column},'$.model') AS model FROM ${table} WHERE json_valid(${column})`, row => {
      add('profile', row.defaultModel)
      add('profile', row.model)
    })
  }
  read('background_runs', `SELECT json_extract(state,'$.provider') AS provider, json_extract(state,'$.model') AS model
    FROM background_runs WHERE json_valid(state) AND json_extract(state,'$.status') NOT IN ('completed','failed','cancelled','succeeded')`,
  row => add('task', row.model, row.provider))
  const fixed = new Map([...candidates].map(([id, target]) => [target, id]))
  read('extension_model_preferences', `SELECT json_extract(value,'$.identity') AS target FROM extension_model_preferences
    WHERE json_valid(value) AND json_extract(value,'$.mode')='fixed'`, row => {
    if (typeof row.target === 'string') add('plugin', fixed.get(row.target), provider)
  })
  return [...refs].map(([id, kinds]) => ({ id, kinds: [...kinds] }))
}
