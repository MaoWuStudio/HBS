// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { HbsCapabilityProvider as Provider } from '@hongbaoshu/frontend-api/plugin'
import type { PluginManagementResult } from '@shared/contracts/pluginManagement'
import type { CapabilityOption, CapabilityView } from '@shared/extensions/businessCapabilities'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { parseTranscription } from '../voice/transcription-contract'
import { field } from './background-manifest'
import { digest } from './background-store'
import { parseCapabilityProvider, identifier, verifyExamples, ensure, validateShape, transform } from './capability-contract'
import { capabilityStore } from './capability-store'
import { capabilityView, checkDependency } from './capability-registry'
import { inspectService, publicData, callService } from './capability-service'
import { publicUsage, executePublicCapability } from './public-capabilities'
import { ensureManagedPluginAuthoringDirectory, normalizePluginAuthoringSlug } from './plugin-authoring-directory'
import type { PluginManagementContext } from './plugin-management'

function shareable(value: unknown) {
  publicData(value)
  const inspect = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(inspect)
    else if (isJsonObject(v))
      for (const [k, item] of Object.entries(v)) {
        ensure(
          !/(?:api[-_]?key|oauth|authorization|bearer|token|credential|private[-_]?key|password|cookie|secret|installationId|leaseId|accountId|endpoint|^url$|^path$|sessionId|runId|rawMessage|chatHistory)/iu.test(
            k,
          ),
          'private_export',
        )
        inspect(item)
      }
    else if (typeof v === 'string')
      ensure(
        !/(?:[a-z]:[\\/]|[\\/]{2}|(?:^|\s)\/\w+\/|[\w.+-]+@[\w.-]+\.\w+|\b(?:sk-|AIza|gh[pousr]_|eyJ)[\w.-]+|bearer\s+|-----BEGIN|data:\w+\/|hbs[-\w]*:|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/iu.test(
          v,
        ),
        'private_export',
      )
  }
  inspect(value)
}

export function exportDocument(providers: Provider[], slug: string) {
  ensure(providers.length > 0 && new Set(providers.map((p) => p.id)).size === providers.length, 'invalid_selection')
  for (const item of providers) {
    ensure('server' in item.target && item.target.packageId && item.target.packageId !== '@profile', 'non_portable_target')
    shareable(item)
  }
  shareable(slug)
  const document = {
    $schema: AGENT_PLUGIN_SCHEMA,
    name: 'local.' + normalizePluginAuthoringSlug(slug),
    version: '1.0.0',
    description: 'Capability adapters',
    extensions: {
      'com.hongbaoshu': { schemaVersion: 1, displayName: slug, contributes: { capabilityProviders: providers } },
    },
  }
  return { file: 'plugin.json', content: JSON.stringify(document, null, 2) + '\n' }
}

function chosen(view: CapabilityView, request: Record<string, unknown>) {
  const option = view.options.find((o) => o.key === request.key)
  ensure(option && option.revision === request.revision, 'option_changed')
  return option
}

function verifyIndependent(p: Provider, examples: unknown, schemas?: { inputSchema?: unknown; outputSchema?: unknown }) {
  verifyExamples(p, examples)
  ensure(Array.isArray(examples))
  for (const ex of examples) {
    ensure(isJsonObject(ex))
    if (schemas) {
      validateShape(schemas.inputSchema, transform(p.input, ex.input))
      if (schemas.outputSchema) validateShape(schemas.outputSchema, ex.response)
    }
    if (p.capability === 'speech.transcribe') {
      parseTranscription(ex.expected, isJsonObject(ex.input) ? ex.input.timestamps : undefined)
      for (const f of p.features ?? []) if (f === 'word' || f === 'segment') parseTranscription(ex.expected, f)
    }
  }
}

async function checkService(o: CapabilityOption, examples: unknown, signal: AbortSignal, guard: () => void) {
  const db = capabilityStore()
  ensure(
    !o.reason ||
      ['needs_check', 'needs_example', 'service_changed', 'missing_schema', 'target_changed', 'incompatible'].includes(
        o.reason,
      ),
    o.reason,
  )
  const previous = db.get('evidence', o.key)
  const current = () => {
    guard()
    ensure(
      db.db.open &&
        db === capabilityStore() &&
        capabilityView().options.find((v) => v.key === o.key)?.revision === o.revision &&
        digest([db.get('evidence', o.key)]) === digest([previous]),
      'option_changed',
    )
  }
  const info = await inspectService(o, signal, current)
  current()
  const evidence = {
    revision: o.revision,
    target: info.identity,
    tool: info.fingerprint,
    shape: info.shape,
    checked: Date.now(),
  }
  const same = previous?.revision === o.revision && previous.target === info.identity && previous.tool === info.fingerprint
  try {
    if (examples !== undefined) verifyIndependent(o.provider, examples, info.schema)
    if (!info.schema.outputSchema && examples === undefined) throw new Error('missing_schema')
    if (!o.provider.input && !o.provider.output && examples === undefined) {
      // Matching property names alone never prove timestamps or required units.
      const required = (s: unknown) => (isJsonObject(s) && Array.isArray(s.required) ? s.required : [])
      const names = (s: unknown) => (isJsonObject(s) && isJsonObject(s.properties) ? Object.keys(s.properties) : [])
      ensure(
        required(info.schema.inputSchema).every((k) => names(o.provider.inputSchema).includes(String(k))) &&
          required(o.provider.outputSchema).every((k) => names(info.schema.outputSchema).includes(String(k))),
        'incompatible',
      )
    }
    if (previous && !same)
      for (const [id, g] of db.all('grant')) {
        if (g.option === o.key) db.put('grant', id, { ...g, suspended: true, automatic: false })
      }
    db.put('evidence', o.key, {
      ...evidence,
      verified: examples ? Date.now() : same ? previous.verified : undefined,
      observed: same ? previous.observed : undefined,
    })
  } catch (error) {
    if (!same)
      db.put('evidence', o.key, { ...evidence, reason: info.schema.outputSchema ? 'incompatible' : 'missing_schema' })
    throw error
  }
  return info.schema
}

export function grant(view: CapabilityView, request: Record<string, unknown>) {
  const c = view.consumers.find((c) => c.key === request.client)
  ensure(c && c.revision === request.caller && c.selected === request.previous, 'consumer_changed')
  const db = capabilityStore()
  const prior = db.get('grant', c.key)
  if (request.action === 'revoke') {
    ensure(prior, 'unbound')
    db.put('grant', c.key, { ...prior, suspended: true, nonce: randomUUID(), automatic: false })
  } else {
    const o = chosen(view, request)
    ensure(c.reason !== 'consumer_disabled', 'consumer_disabled')
    checkDependency(view, c, o)
    const keep =
      prior &&
      !prior.suspended &&
      prior.caller === c.revision &&
      prior.option === o.key &&
      prior.revision === o.revision &&
      prior.local === (!!c.localOnly || request.local === true)
    db.put('grant', c.key, {
      caller: c.revision,
      option: o.key,
      revision: o.revision,
      nonce: keep ? prior.nonce : randomUUID(),
      local: !!c.localOnly || request.local === true,
      automatic: request.automatic === true,
    })
  }
}

export async function manageCapabilities(
  input: unknown,
  signal = new AbortController().signal,
  guard: () => void = () => {},
): Promise<CapabilityView> {
  ensure(isJsonObject(input))
  const view = capabilityView()
  const db = capabilityStore()
  const action = field(input.action)
  guard()
  signal.throwIfAborted()
  if (action === 'list') return view
  if (action === 'generate') {
    const { generateAdapterDraft } = await import('./capability-drafting')
    return { ...view, result: await generateAdapterDraft(input, signal, guard) }
  }
  if (action === 'draft' || action === 'undo' || action === 'delete') {
    const p = action === 'draft' ? parseCapabilityProvider(input.provider) : undefined
    if (p) publicData(p)
    const key = p?.id ?? identifier(input.id)
    const d = db.get('draft', key)
    ensure(input.revision === view.revisions[key], 'draft_changed')
    const source = input.source ?? d?.source
    const upstream = source ? view.options.find((o) => o.key === source && !o.key.startsWith('local/')) : undefined
    if (input.source) ensure(upstream && input.base === upstream.revision, 'upstream_changed')
    if (p && source && !input.source)
      ensure(d?.base && upstream && digest(upstream.provider) === digest(d.base), 'upstream_changed')
    if (p) {
      ensure('server' in p.target && p.target.packageId, 'missing_target')
      if (p.examples?.length) verifyExamples(p, p.examples)
    }
    if (action === 'undo') ensure(d?.previous, 'nothing_to_restore')
    db.put('draft', key, {
      provider: action === 'undo' ? d?.previous : p,
      previous: d?.provider,
      base: action === 'undo' ? d?.rollbackBase : upstream?.provider,
      rollbackBase: d?.base,
      source: upstream?.key ?? d?.source,
    })
  } else if (action === 'check' || action === 'verify') {
    const result = await checkService(chosen(view, input), action === 'verify' ? input.examples : undefined, signal, guard)
    return { ...capabilityView(), result }
  } else if (action === 'test') {
    const o = chosen(view, input)
    ensure(!o.reason && !o.provider.effects.includes('write'), 'unsafe_test')
    ensure(isJsonObject(input.data), 'invalid_input')
    validateShape(o.provider.inputSchema, input.data)
    const current = () => {
      guard()
      chosen(capabilityView(), input)
    }
    const usage = publicUsage(
      { installationId: '@chat', appId: '@chat', publicCapability: o.provider.capability, taskId: o.provider.id },
      'adapter_test',
    )
    publicData(input.data)
    const result = await callService(
      o,
      input.data,
      { ...usage, adapterId: o.key, providerInstallationId: o.targetId },
      signal,
      current,
    )
    if (o.provider.capability === 'speech.transcribe') parseTranscription(result, input.data.timestamps)
    const ev = db.get('evidence', o.key)
    if (ev) db.put('evidence', o.key, { ...ev, observed: Date.now() })
    return { ...capabilityView(), result }
  } else if (action === 'grant' || action === 'revoke') {
    grant(view, input)
  } else if (action === 'repair') {
    ensure(Array.isArray(input.items) && input.items.length)
    const items = input.items
    db.db.transaction(() => {
      for (const item of items) {
        ensure(isJsonObject(item) && item.action === 'grant')
        grant(capabilityView(), item)
      }
    })()
  } else if (action === 'preview' || action === 'export') {
    ensure(Array.isArray(input.ids))
    const slug = field(input.slug)
    const out = exportDocument(
      input.ids.map((id) => {
        const item = view.options.find((o) => o.key === 'local/' + identifier(id))
        ensure(item && !item.review?.length, 'draft_changed')
        return item.provider
      }),
      slug,
    )
    if (action === 'preview') return { ...view, export: out }
    ensure(input.content === out.content, 'preview_changed')
    const { sourcePath } = ensureManagedPluginAuthoringDirectory(slug)
    ensure((await fs.readdir(sourcePath)).length === 0, 'directory_exists')
    guard()
    await fs.writeFile(path.join(sourcePath, out.file), out.content, { flag: 'wx', encoding: 'utf8' })
    return { ...view, export: { ...out, directory: sourcePath } }
  } else throw new Error('unknown_action')
  return capabilityView()
}

export async function manageAgentCapabilities(
  request: Record<string, unknown>,
  ctx: PluginManagementContext,
): Promise<PluginManagementResult> {
  const action = field(request.action)
  const view = capabilityView()
  const scope = { installationId: '@chat', appId: '@chat', taskId: '', publicCapability: String(request.id) }
  if (action === 'list')
    return {
      status: 'completed',
      capabilities: view.consumers
        .filter((c) => c.installationId === '@chat')
        .map((c) => ({ id: c.id, reason: c.reason, selected: c.selected, options: c.options })),
    }
  if (action === 'inspect') {
    const o = view.options.find((v) => v.key === request.key)
    ensure(o, 'missing_provider')
    return { status: 'completed', capabilities: o }
  }
  ensure(['generate', 'call', 'draft', 'check', 'export', 'preview', 'undo'].includes(action), 'host_confirmation_required')
  const before =
    action === 'call' ? view.consumers.find((c) => c.installationId === '@chat' && c.id === request.id) : undefined
  const option = view.options.find((o) => o.key === before?.selected)
  if (action === 'call') ensure(before && !before.reason && option, 'not_authorized')
  const proposal = option
    ? { request, provider: option.provider.title, service: option.targetName, effects: option.provider.effects }
    : action === 'export'
      ? (await manageCapabilities({ ...request, action: 'preview' })).export
      : request
  const review = await ctx.approve(
    [{ key: 'plugins', label: '插件能力 · ' + action, before: null, after: JSON.parse(JSON.stringify(proposal)) }],
    true,
  )
  if (!review.approved)
    return { status: review.status === 'cancelled' ? 'cancelled' : 'blocked', saved: false, message: review.message }
  ctx.assertCurrent()
  if (action === 'call') {
    ensure(
      digest([before, option]) ===
        digest([
          capabilityView().consumers.find((c) => c.key === before?.key),
          capabilityView().options.find((o) => o.key === option?.key),
        ]),
      'option_changed',
    )
    const usage = publicUsage(scope)
    const value = await executePublicCapability({
      ...scope,
      data: request.data,
      usage: { ...usage, sessionId: ctx.sessionId },
      signal: ctx.signal ?? new AbortController().signal,
      assertCurrent: ctx.assertCurrent,
    })
    return { status: 'completed', capabilities: value }
  }
  const result = await manageCapabilities(request, ctx.signal, ctx.assertCurrent)
  return {
    status: 'completed',
    saved: action !== 'preview',
    capabilities:
      result.export ??
      result.result ??
      result.options.find((o) => o.key === 'local/' + (isJsonObject(request.provider) ? request.provider.id : request.id)),
  }
}
