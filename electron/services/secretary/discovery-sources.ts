// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { EXTENSION_ASSISTANT_APP_METADATA_KEY } from '@shared/extensions/extensionAssistantApp'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import type { HbsDiscoverySettings } from '@hongbaoshu/frontend-api/plugin'
import { loadConfig } from '../config/config-store'
import { resolveWorkspaceScene } from '../harness/agents/workspace-session-profile'
import { getMessagesByIdsFromDatabase } from '../persistence/database/app-database'
import { HBS_HARNESS_CORE_TURNS_TABLE } from '../persistence/database/hbs-harness-storage-schema'
import { record, required } from './secretary-validation'

export const discoveryDefault: HbsDiscoverySettings = {
  mode: 'on_demand', workspacePaths: [], sessionIds: [], userOnly: true,
  intervalMinutes: 15, start: '00:00', end: '00:00',
}

export function readDiscoverySettings(value: unknown): HbsDiscoverySettings {
  if (!record(value)) throw new Error('Invalid discovery settings')
  const { mode, userOnly, intervalMinutes } = value
  if (mode !== 'independent' && mode !== 'on_demand' && mode !== 'proactive' || typeof userOnly !== 'boolean' ||
    typeof intervalMinutes !== 'number' || !Number.isSafeInteger(intervalMinutes * 60000) || !Number.isInteger(intervalMinutes) ||
    intervalMinutes < 1) throw new Error('Invalid discovery settings')
  const time = (input: unknown) => {
    const clock = required(input)
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(clock)) throw new Error('Invalid discovery time')
    return clock
  }
  const list = (input: unknown) => {
    if (!Array.isArray(input)) throw new Error('Invalid discovery sources')
    return [...new Set(input.map(required))]
  }
  return { mode, userOnly, intervalMinutes, start: time(value.start), end: time(value.end),
    workspacePaths: list(value.workspacePaths), sessionIds: list(value.sessionIds) }
}

export function discoveryWithinWindow(settings: HbsDiscoverySettings, now: number) {
  const { start, end } = settings
  if (start === end) return true
  const date = new Date(now)
  const time = [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, '0')).join(':')
  return start < end ? time >= start && time < end : time >= start || time < end
}

export function digestDiscovery(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

interface Source {
  id: string
  title: string
  instance: string
  workspacePath: string | null
  plugin: boolean
  identity: string
}

export function discoveryCatalog(db: Database.Database, selector?: string | { referencedBy: string }) {
  const config = loadConfig(['workspaces', 'workspaceCollections', 'appearance'])
  const workspaces = new Map<string, string>()
  for (const entry of config.workspaces ?? []) {
    if (entry?.id && entry.path) workspaces.set(entry.path, entry.id)
  }
  const query = `SELECT s.id, s.title, i.instance_id instance, s.metadata, s.message_count count
    FROM sessions s JOIN session_security_instances i ON i.session_id=s.id`
  const rows = typeof selector === 'string' ? db.prepare(query + ' WHERE s.id=?').all(selector) :
    selector ? db.prepare(query + ` WHERE s.id IN (
      SELECT session FROM secretary_discovery_refs WHERE owner=? AND state<>'seen'
      UNION SELECT r.session FROM secretary_discovery_candidates c
        JOIN secretary_discovery_evidence e ON e.candidate=c.id
        JOIN secretary_discovery_refs r ON r.owner=c.owner AND r.version=e.version WHERE c.owner=?)`)
      .all(selector.referencedBy, selector.referencedBy)
      : db.prepare(query + ' ORDER BY s.updated_at DESC').all()
  const sessions = new Map<string, Source>()
  for (const row of rows) {
    if (!record(row) || typeof row.id !== 'string' || typeof row.instance !== 'string' || typeof row.title !== 'string') continue
    try {
      const meta: unknown = row.metadata == null ? {} : JSON.parse(required(row.metadata))
      if (!record(meta) || meta.trashKind || meta.archivedAt != null || hasSecretaryProfile(meta) ||
        hasExtensionAgentProfile(meta) || AGENT_TASK_METADATA_KEY in meta || meta.secretaryBackground || meta.extensionBackground) continue
      const nav = projectSessionIndexNavigationFields(meta, Number(row.count))
      if (nav.sessionKind !== 'conversation' || nav.provisionalDraft) continue
      const workspacePath = nav.workspacePath ?? null
      const scene = resolveWorkspaceScene(config, meta, workspacePath, undefined, () => {})
      if (!scene && (meta.workspaceSlot || EXTENSION_ASSISTANT_APP_METADATA_KEY in meta)) continue
      const identity = digestDiscovery([row.instance, workspacePath, workspacePath && workspaces.get(workspacePath),
        nav.workspaceCollectionId, nav.extensionAssistantApp, scene?.source.extensionId, scene?.source.packageId, scene?.source.slotId])
      sessions.set(row.id, { id: row.id, title: row.title, instance: row.instance, workspacePath, plugin: !!scene, identity })
    } catch { /* An unreadable session cannot confer authority on another. */ }
  }
  return { workspaces, sessions }
}

interface Bindings { sessions: [string, string][]; workspaces: [string, string][] }
export function bindDiscoverySources(settings: HbsDiscoverySettings, catalog: ReturnType<typeof discoveryCatalog>): Bindings {
  return {
    sessions: settings.sessionIds.map(id => [id, required(catalog.sessions.get(id)?.identity)]),
    workspaces: settings.workspacePaths.map(path => [path, required(catalog.workspaces.get(path))]),
  }
}
export function readDiscoveryBindings(value: unknown): Bindings {
  if (!record(value)) throw new Error('Invalid discovery sources')
  const entries = (input: unknown) => {
    if (!Array.isArray(input)) throw new Error('Invalid discovery bindings')
    return input.map((entry: unknown): [string, string] => {
      if (!Array.isArray(entry)) throw new Error('Invalid discovery binding')
      return [required(entry[0]), required(entry[1])]
    })
  }
  return { sessions: entries(value.sessions), workspaces: entries(value.workspaces) }
}

export function permittedSources(catalog: ReturnType<typeof discoveryCatalog>, settings: HbsDiscoverySettings, bindings: Bindings) {
  const selected = new Map<string, Source>()
  if (settings.mode !== 'proactive') return selected
  const sessions = new Map(bindings.sessions)
  const workspaces = new Map(bindings.workspaces)
  for (const source of catalog.sessions.values()) {
    const path = source.workspacePath
    if ((settings.sessionIds.includes(source.id) && sessions.get(source.id) === source.identity) ||
      (!source.plugin && path && settings.workspacePaths.includes(path) && workspaces.has(path) &&
        workspaces.get(path) === catalog.workspaces.get(path))) selected.set(source.id, source)
  }
  return selected
}

export interface DiscoveryReference {
  session: string
  message: string
  turn: string
  at: number
  role: 'user' | 'assistant'
  version: string
  identity: string
  instance: string
  workspace: string | null
}

// Only immutable headers are read here. A branch cannot authorize a parent's inherited prefix.
// Follow the current rollout to the last immutable entry that owns this message.
function versionOf(db: Database.Database, source: Source, message: string) {
  const binding = db.prepare(`WITH RECURSIVE lineage(id,stop,depth,visited) AS (
    SELECT current_rollout_id,NULL,0,',' || hex(current_rollout_id) || ',' FROM session_history_heads WHERE session_id=?
    UNION ALL
    SELECT r.history_base_rollout_id,r.history_base_end_ordinal_exclusive,l.depth+1,l.visited || hex(r.history_base_rollout_id) || ','
    FROM session_history_rollouts r JOIN lineage l ON r.rollout_id=l.id WHERE r.session_id=?
      AND r.history_base_rollout_id IS NOT NULL AND instr(l.visited,',' || hex(r.history_base_rollout_id) || ',')=0
  ) SELECT e.rollout_id,e.entry_ordinal FROM lineage l
    JOIN session_history_rollouts r ON r.rollout_id=l.id
    JOIN session_history_entries e ON e.rollout_id=l.id
    WHERE r.session_id=? AND e.message_id=? AND (l.stop IS NULL OR e.entry_ordinal<l.stop)
    ORDER BY l.depth,e.entry_ordinal DESC LIMIT 1`).get(source.id, source.id, source.id, message)
  return record(binding) ? digestDiscovery([source.instance, message, binding]) : undefined
}

export function discoveryReferences(db: Database.Database, source: Source, userOnly: boolean,
  selection: { turn: string } | { from: number; until: number }) {
  const rows = db.prepare(`SELECT turn_id turn, input_message_id input, assistant_message_id assistant,
      steering_message_ids_json steering, json_extract(assistant_metadata_json, '$.hbsPresentationV1.requestId') request
    FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id=? AND status='completed' AND outcome_json IS NULL
      AND retry_of IS NULL AND continuation_of IS NULL
      AND ${'turn' in selection ? 'turn_id=?' : 'started_at<? AND completed_at>=?'} ORDER BY turn_ordinal`)
    .all(source.id, ...('turn' in selection ? [selection.turn] : [selection.until, selection.from]))
  const refs: DiscoveryReference[] = []
  const query = db.prepare('SELECT timestamp,role FROM messages WHERE session_id=? AND id=? AND is_complete=1')
  for (const row of rows) {
    if (!record(row) || typeof row.turn !== 'string' || typeof row.input !== 'string' ||
      typeof row.request === 'string' && /^(?:schedule|goal|handoff|secretary-report|delegation|routine|research|dream|discovery):/u.test(row.request)) continue
    const steering: unknown = typeof row.steering === 'string' ? JSON.parse(row.steering) : []
    const inputs = [row.input, ...(Array.isArray(steering) ? steering : [])]
    for (const message of userOnly ? inputs : [...inputs, row.assistant]) {
      if (typeof message !== 'string') continue
      const entry = query.get(source.id, message)
      if (!record(entry) || typeof entry.timestamp !== 'number' || (entry.role !== 'user' && entry.role !== 'assistant') ||
        entry.role !== (message === row.assistant ? 'assistant' : 'user') ||
        'from' in selection && (entry.timestamp < selection.from || entry.timestamp >= selection.until)) continue
      const version = versionOf(db, source, message)
      if (version) refs.push({ session: source.id, turn: row.turn, role: entry.role, message, at: entry.timestamp,
        version, identity: source.identity, instance: source.instance, workspace: source.workspacePath })
    }
  }
  return refs
}

export function validDiscoveryReference(db: Database.Database, sources: Map<string, Source>, ref: DiscoveryReference, userOnly: boolean) {
  const source = sources.get(ref.session)
  return !!source && source.identity === ref.identity && (!userOnly || ref.role === 'user') &&
    source.instance === ref.instance && source.workspacePath === ref.workspace &&
    versionOf(db, source, ref.message) === ref.version &&
    !!db.prepare(`SELECT 1 FROM messages WHERE session_id=? AND id=? AND role=? AND timestamp=? AND is_complete=1`)
      .get(ref.session, ref.message, ref.role, ref.at)
}

export function readDiscoveryText(db: Database.Database, ref: DiscoveryReference) {
  const row = getMessagesByIdsFromDatabase(db, ref.session, [ref.message], { imageRead: 'text' })[0]
  if (!row || row.role !== ref.role || !row.isComplete || row.timestamp !== ref.at) throw new Error('Invalid discovery source')
  return row.content
}
