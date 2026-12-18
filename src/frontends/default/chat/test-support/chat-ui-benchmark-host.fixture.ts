// SPDX-License-Identifier: MPL-2.0
import type { HbsFrontendClient, HbsConversationView } from '@hongbaoshu/frontend-api/experimental'
import { useWorkbenchStore } from '@/store'
import { createDefaultRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import type { ComposerDraftRecord, ComposerDraftRequest, ComposerDraftResult, ComposerDraftAsset } from '@shared/chat/chatComposerDraft'

// Deliberately local fixture ports: no database, Provider, user profile, filesystem
// access or network. Missing optional capabilities stay absent instead of silently
// returning a successful result for arbitrary requests.
const noop = () => undefined
const subscribe = () => noop
const model = { id: 'native::benchmark-model', name: 'Benchmark model', source: { id: 'fixture', name: 'Local fixture', kind: 'local' as const } }
const models = { selectedModelId: model.id, items: [model] }
let conversation: HbsConversationView = { sessionId: null, items: [], activity: 'idle' }
const listeners = new Set<() => void>()
useWorkbenchStore.subscribe(state => {
  const sessionId = state.currentSessionId
  const activity = state.messages.at(-1)?.isComplete === false ? 'in_progress' : 'idle'
  if (conversation.sessionId === sessionId && conversation.activity === activity) return
  conversation = { sessionId, items: [], activity }
  listeners.forEach(listener => listener())
})
const unsupported = async () => ({ ok: false as const, error: { code: 'fixture_no_side_effects', message: 'Benchmark does not submit work.' } })

// The real composer consumes public conversation activity/model resources and
// the real store for history. Public transcript items are unused by this entry.
export const benchmarkClient = {
  contractVersion: 1,
  capabilities: {},
  conversation: { getSnapshot: () => conversation, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }, send: unsupported, stop: unsupported },
  models: { getSnapshot: () => models, subscribe, select: unsupported },
} as unknown as HbsFrontendClient

const drafts = new Map<string, ComposerDraftRecord>()
const assets = new Map<string, ComposerDraftAsset>()
export const benchmarkDraftHostStats = { reads: 0, writes: 0, serializedBytes: 0 }
async function composerDraft(request: ComposerDraftRequest): Promise<ComposerDraftResult> {
  // Exercise the Renderer autosave owner with an asynchronous structured-clone
  // boundary. This intentionally does not measure real IPC or SQLite durability.
  await Promise.resolve()
  const input = structuredClone(request)
  const key = JSON.stringify(input.key)
  const current = drafts.get(key) ?? { ...input.key, revision: 0, mutationId: '', updatedAt: 0,
    document: { version: 1 as const, textRevision: 0, body: { text: '', quotes: [], attachments: [], expandedQuotes: {} } } }
  if (input.type === 'read') { benchmarkDraftHostStats.reads += 1; return { ok: true, record: structuredClone(current), assets: [...assets.values()] } }
  if (input.type !== 'write') return { ok: false, error: 'fixture_bind_not_exercised' }
  if (input.expectedRevision !== current.revision) return { ok: false, error: 'conflict', record: current }
  benchmarkDraftHostStats.writes += 1
  benchmarkDraftHostStats.serializedBytes += new TextEncoder().encode(JSON.stringify(input)).length
  input.assets.forEach(asset => assets.set(asset.id, asset))
  const record = { ...input.key, revision: current.revision + 1, mutationId: input.mutationId, updatedAt: Date.now(), document: input.document }
  drafts.set(key, record)
  return { ok: true, record: structuredClone(record) }
}

export function installBenchmarkHost() {
  const digest = `sha256:${'a'.repeat(64)}`
  const permission = async ({ sessionId = 'benchmark' } = {}) => ({ ok: true, catalogDigest: digest, catalogGeneration: 1,
    selection: { schemaVersion: 1, sessionId, profileId: ':workspace', approvalPolicy: 'on-request', approvalReviewer: 'user', modeId: 'request', revision: 1, source: 'session-metadata' },
    profiles: [{ profileId: ':workspace', kind: 'built-in', selectable: true, profileDigest: digest, compilerVersion: 'v1', diagnostics: [] }],
  })
  const host = {
    composerDraft,
    getHbsSessionPermissionProfile: permission,
    getHbsDefaultPermissionProfile: permission,
    listAssetManifests: async () => ({ roots: { profileRoot: 'fixture', workspaceRoot: null }, assets: [], errors: [] }),
    readProviderQuotas: async () => ({ generatedAt: 1, channels: [] }),
    readWorkspaceCollections: async () => ({ schemaVersion: 1, collections: [] }),
    onWorkspaceCollectionsChanged: subscribe,
    loadAgentProfiles: async () => [],
    getSessionMetadata: async () => ({}),
    getRuntimeContextLedger: async () => ({ contextPolicy: createDefaultRuntimeContextPolicy() }),
    getRuntimeContextPolicy: async () => createDefaultRuntimeContextPolicy(),
  }
  Object.defineProperty(window, 'workbench', { configurable: true, value: host })
}
