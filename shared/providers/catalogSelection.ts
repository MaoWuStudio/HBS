// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechEndpoint } from './capabilities/speech'
import { isRealtimeChannel, realtimeEndpoint } from './capabilities/realtimeVoice'
import { isOfficialMetaEndpoint } from './capabilities/meta'
import { officialDualProtocolEndpoints } from './openaiProtocol'
import { subscriptionPreset, subscriptionRoute } from './subscriptionPresets'
import { isXaiChannel } from './providerOAuth'
import { isChatCatalogModel, matchesModelRule, type ProviderModelPolicy } from './modelDirectory'
import { isOfficialAnthropicMessagesBaseUrl, isOfficialGoogleGenerateContentBaseUrl, isOfficialGoogleVertexOpenApiBaseUrl,
  OFFICIAL_API_PROVIDER_PRESETS, resolveOfficialOpenAICodexEndpoint, resolveOfficialOpenAIEndpoint } from './providerDefaults'
import { isRetiringModel, type ProviderCatalogModel } from './providerModelCatalog'
import { recommendedTrack } from './catalogRecommendations'

type Selection = NonNullable<ProviderModelPolicy['selection']>
type Model = Pick<ProviderCatalogModel, 'id'> & Partial<ProviderCatalogModel>
const versionOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const preview = /(?:^|[-_.])(?:preview|experimental|exp|beta|alpha|rc\d*)(?:$|[-_.])/iu
const specialist = /(?:^|[-_.])(?:healthcare|medical|cyber|coding|codex|search|research|computer-use|instruct|audio|translate|translation|safety|guard|diarize|robotics|browser|deepthink)(?:$|[-_.])/iu
const snapshotDate = /[-_](20\d{2})-?(\d{2})-?(\d{2})$/u
const version = /(?:^|[-_])v?(\d+(?:[.-]\d+)*)(?=$|[-_])/iu
const compactVariant = /-(?:mini|lite|nano)$/u

export function primaryCatalog(provider: string, endpoint?: string | null, adapter?: string | null): boolean {
  if (adapter) return false
  if (subscriptionRoute(provider, endpoint ?? undefined)) return true
  if (isSpeechChannel(provider)) return !!speechEndpoint(provider, endpoint ?? undefined)
  if (isRealtimeChannel(provider) && realtimeEndpoint(provider, endpoint ?? undefined)) return true
  if (provider === 'meta_muse') return isOfficialMetaEndpoint(endpoint ?? undefined)
  if (provider === 'moonshotai') return !!officialDualProtocolEndpoints(provider, endpoint ?? undefined)
  if (provider === 'deepseek' && endpoint) return /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/iu.test(endpoint)
  if (provider === 'openai') return !!resolveOfficialOpenAIEndpoint(endpoint)
  if (provider === 'google') return isOfficialGoogleGenerateContentBaseUrl(endpoint)
  if (provider === 'google-vertex') return !endpoint || isOfficialGoogleVertexOpenApiBaseUrl(endpoint)
  if (provider === 'anthropic') return isOfficialAnthropicMessagesBaseUrl(endpoint)
  if (provider === 'openai-codex') return !!resolveOfficialOpenAICodexEndpoint(endpoint)
  const preset = OFFICIAL_API_PROVIDER_PRESETS.find(item => item.id === (isXaiChannel(provider) ? 'xai' : provider))
  if (!preset) return false
  return !endpoint || endpoint.replace(/\/+$/u, '') === preset.defaultEndpoint.replace(/\/+$/u, '')
}

const operations = ['chat', 'live', 'stt-stream', 'stt', 'tts', 'image', 'image-edit', 'video', 'model3d', 'audio'] as const

// A generic family can contain several parallel products. Only a scoped, canonical
// identity can describe the release behind an opaque deployment ID.
function productName(provider: string, row: Model, id: string) {
  const canonical = row.catalogHints?.canonical_model_id?.toLowerCase()
  if (!canonical || row.productLine || id.includes('/') || version.test(id.replace(snapshotDate, ''))) return id
  const vendor = provider === 'google-vertex' ? 'google' : provider
  const name = canonical.startsWith(vendor + '/') ? canonical.slice(vendor.length + 1) : canonical
  if (name.includes('/') || !version.test(name) || compactVariant.test(id) !== compactVariant.test(name)) return id
  return name
}

// A release track is only comparable inside one channel and purpose. The wire ID
// survives intact. Neither a common family nor the presence of a date implies an alias.
export function catalogProduct(provider: string, row: Model, operation?: typeof operations[number]) {
  const id = row.id.toLowerCase().replace(provider === 'google-vertex' ? /^google\//u : /^models\//u, '')
  const chat = isChatCatalogModel(row)
  const purpose = operation ?? (chat ? 'chat' : (['live', 'stt-stream', 'stt', 'tts', 'image', 'video', 'model3d', 'audio'] as const)
    .find(kind => row.capabilities?.includes(kind)))
  const name = productName(provider, row, id)
  const dated = id.match(snapshotDate) ?? name.match(snapshotDate)
  const base = name.replace(snapshotDate, '').replace(/[-_.](?:preview|experimental|exp|beta|alpha|rc\d*)(?:[-_.]\d+)*$/u, '')
  const labeledVersion = provider === 'deepseek' ? row.displayName?.match(/deepseek[ -]v(\d+(?:\.\d+)?)/iu)?.[1] : undefined
  const series = base.match(version)
  const line = row.productLine?.trim().toLowerCase()
  const declared = row.modelVersion?.match(/^v?(\d+(?:\.\d+)*)$/iu)?.[1]
  const numbered = series?.[1]?.replaceAll('-', '.') ?? labeledVersion
  // Only an explicit GPT generation in the product name can retire an older lineup.
  // Provider revisions may be counters or compact dates.
  const generation = Number(base.match(/^gpt-(\d+)(?:[.-]|$)/u)?.[1])
  // Some gateways return the same deployment revision for every model.
  const release = (line ? declared : undefined) ?? numbered ?? declared ?? ''
  const stem = base.replace(version, '').replace(/[-_]+/gu, '-')
  // Preserve the position of version tokens for unfamiliar numbering schemes.
  // Google Transcribe restarted numbering after 3.5 (see voiceRouting).
  const transcribe = (provider === 'google' || provider === 'google-vertex')
    && /^gemini-transcribe(?:-live)?$/u.test(stem)
  const restarted = transcribe && /^gemini-transcribe-(?:live-)?\d/u.test(base)
  const variant = stem.match(compactVariant)?.[0]
  const branch = line ? line + (variant && !line.endsWith(variant) ? variant : '')
    : transcribe || stem === 'gpt-transcribe' || !series || provider === 'deepseek' || base.endsWith(series[0] + (variant ?? ''))
      ? stem : base.replace(version, '-#')
  // These are alternate products or aliases, never a replacement for the general line.
  const special = specialist.test(provider === 'openai-codex' ? id.replace(/-codex(?=-|$)/u, '') : id)
    || /(?:^|[-_.])latest(?:$|[-_.])/u.test(id) || /^(?:ft:|chatgpt-|gpt-(?:realtime-whisper|live-transcribe))/u.test(id)
    || /^(?:embedding|rerank|moderation)$/u.test(row.catalogHints?.type ?? '')
  return { branchId: [provider, purpose, branch].join(':'), purpose, stem, release, numbered, generation, restarted,
    variantKind: special ? 'specialist' : 'general', preview: preview.test(id) || preview.test(name),
    date: dated ? dated.slice(1).join('') : '', time: Date.parse(row.releaseDate ?? '') || 0 }
}

type Product = ReturnType<typeof catalogProduct>
function compare(a: Product, b: Product) {
  return Number(a.preview) - Number(b.preview)
    || Number(b.restarted) - Number(a.restarted)
    || versionOrder.compare(b.release, a.release)
    || versionOrder.compare(b.numbered ?? '', a.numbered ?? '')
    || Number(!!a.date) - Number(!!b.date)
    || b.date.localeCompare(a.date) || b.time - a.time
}

export function referenceOnly(row: Model) {
  return row.catalogSource === 'official_reference' || !!row.origins?.some(origin => origin.evidence === 'reference')
}

function eligible(row: Model) {
  return !referenceOnly(row) && selectable(row)
}

function selectable(row: Model) {
  return !row.incompleteScope && row.availability !== 'removed' && row.lifecycle !== 'retired' && !row.ollamaCloud && !isRetiringModel(row)
}

function recommendedIds(provider: string, models: readonly Model[], excluded: ReadonlySet<string>) {
  const winners = new Map<string, { id: string; product: Product; rolling: boolean; reference: boolean }>()
  for (const row of models) {
    if (!selectable(row)) continue
    const reference = referenceOnly(row)
    const match = recommendedTrack(provider, row, reference)
    if (!match) continue
    const product = catalogProduct(provider, row)
    if (product.preview) continue
    // Some products embed the generation in the name (Kimi K, MiniMax M).
    if (!row.productLine && match.release) product.release = match.release
    const previous = winners.get(match.track)
    if (!previous || (Number(previous.rolling) - Number(match.rolling) || compare(product, previous.product)
      || Number(reference) - Number(previous.reference) || previous.id.localeCompare(row.id)) < 0) {
      winners.set(match.track, { id: row.id, product, rolling: match.rolling, reference })
    }
  }
  // Decide the recommended release before applying individual opt-outs. Removing
  // a recommendation must not immediately select its predecessor on refresh.
  return new Set([...winners.values()].map(item => item.id).filter(id => !excluded.has(id)))
}

// Small product-line exceptions. Only suppress the previous lineup when its
// successor is actually supplied. Never transfer a fixed binding between lines.
function previousLineup(provider: string, item: Product, supplied: Set<string>) {
  if (provider === 'openai') {
    if (item.purpose === 'chat' && supplied.has('modern-gpt')) {
      return /^(?:gpt-4o.*|o\d.*)$/u.test(item.stem)
        || /^(?:gpt|gpt-(?:mini|nano|pro|turbo))$/u.test(item.stem) && item.generation < 6
    }
    if (item.purpose === 'stt' && supplied.has('gpt-transcribe')) return /^(?:whisper|gpt-4o.*)$/u.test(item.stem)
    if ((item.purpose === 'image' || item.purpose === 'image-edit') && supplied.has('image-variants')) return /^(?:gpt-image|gpt-image-mini|dall-e)$/u.test(item.stem)
    if (item.purpose === 'tts' && supplied.has('gpt-realtime')) return /^(?:tts|gpt-4o)/u.test(item.stem)
  }
  if ((provider === 'google' || provider === 'google-vertex') && item.purpose === 'chat' && supplied.has('modern-gemini')) {
    return /^(?:gemini-(?:flash|pro)(?:-lite)?|gemma-.*)$/u.test(item.stem) && Number.parseInt(item.release) < 4
  }
  return provider === 'deepseek' && supplied.has('deepseek-flash') && /^deepseek-(?:chat|reasoner)$/u.test(item.stem)
}

function currentIds(provider: string, models: readonly Model[], excluded: ReadonlySet<string>) {
  const rows = models.filter(eligible).flatMap(row => operations.flatMap(purpose => {
    if (purpose === 'chat' ? !isChatCatalogModel(row) : !row.capabilities?.includes(purpose)) return []
    const product = catalogProduct(provider, row, purpose)
    return product.variantKind === 'general' ? [{ row, product }] : []
  }))
  const byPurpose = new Map(operations.map(purpose => [purpose, new Set<string>()]))
  for (const { product } of rows) {
    if (product.preview || !product.purpose) continue
    const supplied = byPurpose.get(product.purpose)!
    supplied.add(product.stem)
    if (product.generation >= 6 && !compactVariant.test(product.stem)) supplied.add('modern-gpt')
    if (/^gemini-(?:carbon|argon|neon|hydrogen|helium)$/u.test(product.stem)) supplied.add('modern-gemini')
    if (/^gpt-image-(?:flare|sunburst)$/u.test(product.stem)) supplied.add('image-variants')
  }
  const winners = new Map<string, typeof rows[number]>()
  for (const candidate of rows) {
    const { product, row } = candidate
    if (excluded.has(row.id) || !product.purpose || previousLineup(provider, product, byPurpose.get(product.purpose)!)) continue
    const previous = winners.get(product.branchId)
    if (!previous || (compare(product, previous.product) || row.id.localeCompare(previous.row.id)) < 0) {
      winners.set(product.branchId, candidate)
    }
  }
  return new Set([...winners.values()].map(({ row }) => row.id))
}

export function compareModelPreference(provider: string, a: Model, b: Model, policy?: ProviderModelPolicy) {
  const left = catalogProduct(provider, a), right = catalogProduct(provider, b)
  return Number(!!policy?.favorites?.includes(b.id)) - Number(!!policy?.favorites?.includes(a.id))
    || Number(left.variantKind === 'specialist') - Number(right.variantKind === 'specialist')
    || Number(left.preview) - Number(right.preview)
    || Number(compactVariant.test(left.stem)) - Number(compactVariant.test(right.stem))
    || compare(left, right) || a.id.localeCompare(b.id)
}

/** One projection for discovery, configuration previews and automatic updates.
 * No previous computed membership is fed back into the new rule. */
export function projectCatalogSelection(provider: string, models: readonly Model[], policy: ProviderModelPolicy,
  direct: boolean, defaultModel?: string) {
  const selection = policy.selection ?? { preset: 'current' }
  const excluded = new Set(selection.excluded)
  function generate(omitted: ReadonlySet<string>) {
    const ids = !direct || selection.preset === 'rules' ? new Set<string>()
      : selection.preset === 'recommended' ? recommendedIds(provider, models, omitted) : currentIds(provider, models, omitted)
    if (policy.autoInclude) for (const row of models) {
      if (!omitted.has(row.id) && eligible(row) && matchesModelRule(row, policy.autoInclude)) ids.add(row.id)
    }
    // Some plans publish only a reference directory. Offer the documented starter
    // model without manufacturing evidence of access or undoing explicit exclusions.
    if (direct && selection.preset === 'current' && !ids.size && !defaultModel && !selection.pinned?.length
      && !policy.autoInclude && models.length && models.every(referenceOnly)) {
      const starter = subscriptionPreset(provider)?.models[0]
      if (starter && !omitted.has(starter) && models.some(row => row.id === starter && selectable(row))) ids.add(starter)
    }
    return ids
  }
  const generated = generate(excluded)
  const allowed = new Set([...generated, ...selection.pinned ?? []])
  if (defaultModel) allowed.add(defaultModel)
  for (const row of models) {
    if (row.retainedBy?.length && !row.incompleteScope && !referenceOnly(row) && !row.ollamaCloud
      && row.availability !== 'removed' && row.lifecycle !== 'retired') allowed.add(row.id)
  }
  for (const id of excluded) allowed.delete(id)

  // Restore exclusions before deciding which additions really need to be pinned.
  // An older choice is automatic when all newer releases are still excluded.
  function edit(before: readonly string[], after: readonly string[], previous: Selection = selection): Selection {
    const pinned = new Set(previous.pinned)
    const omitted = new Set(previous.excluded)
    const current = new Set(before), next = new Set(after)
    for (const id of current) if (!next.has(id)) {
      pinned.delete(id)
      omitted.add(id)
    }
    const additions = [...next].filter(id => !current.has(id))
    for (const id of additions) omitted.delete(id)
    if (additions.length) {
      const automatic = generate(omitted)
      for (const id of additions) if (!automatic.has(id)) pinned.add(id)
    }
    return { preset: previous.preset, ...(pinned.size && { pinned: [...pinned].sort() }),
      ...(omitted.size && { excluded: [...omitted].sort() }) }
  }
  return { generated, enabled: [...allowed].sort(), edit }
}
