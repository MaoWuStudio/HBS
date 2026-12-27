// SPDX-License-Identifier: MPL-2.0
import { isModelPurpose } from '@shared/extensions/modelPicker'
import { readRegexRulesSettings, type RegexRulePackContribution } from '@shared/regex'
import type {
  ExtensionCapabilityRequirement,
  ExtensionActionContribution,
  ExtensionAgentContribution,
  ExtensionAppContribution,
  ExtensionCommand,
  ExtensionControlOverlayContribution,
  ExtensionLanguagePackContribution,
  ExtensionManifestV1,
  ExtensionProviderAdapterContribution,
  ExtensionSettingContribution,
  ExtensionSlashCommandContribution,
  ExtensionShellLayoutContribution,
  ExtensionStyleContribution,
  ExtensionThemeContribution,
  ExtensionSkillContribution,
  ExtensionControlContribution,
  ExtensionContributions,
  ExtensionDiagnostic,
  ExtensionDocContribution,
  ExtensionI18nCatalog,
  ExtensionWidgetContribution,
  ExtensionWidgetTone,
} from '@shared/extensions/extensionContracts'
import { EXTENSION_LOCALE_TAG_RE, isAppLocale } from '@shared/i18n/localeContract'
import {
  isHexColorString,
  normalizeControlOverlayThemePatch,
} from '@shared/computer-use/controlOverlayTheme'
import type { SkillSlotContribution } from '@shared/assets/skillCatalog'
import type { WorkspaceSlotContribution } from '@shared/workspace/workspaceCollections'
import { isSessionCompactionMode } from '@shared/runtime/runtimeContextPolicy'
import { promptModuleFieldIssue } from '@shared/prompts/promptModuleManifest'
import type { HbsPluginModalityProvider, HbsPluginModalityKind, HbsPluginSessionProfile, HbsPluginPromptModule, HbsWorkspaceSessionProfile } from '@hongbaoshu/frontend-api/plugin'
import path from 'node:path'
import { isProviderAdapterBaseProtocol, isProviderAdapterIdPart } from '@shared/providers/providerAdapterContracts'
import { parseProviderAdapterCatalog } from '@shared/providers/providerAdapterCatalog'
import { readQuickActions, readSurfaceCommand } from '@shared/extensions/extensionQuickActions'
import { cloneFrozenJsonValue, isJsonObject } from '@shared/providers/providerContinuationJson'
import { parseCapabilityProvider, parseCapabilityRequirement } from './capability-contract'
import { backgroundTaskParser } from './background-manifest'
import { parseExtensionToolContribution } from './extension-tool-contributions'
import { parseExtensionHook } from './extension-hook-contributions'
import { sensitiveDeclaredSettingIds } from './extension-sensitive-config'

import { ExtensionOperationError, extensionRelativePath, isExtensionRecord } from './extension-validation'

export { ExtensionOperationError, extensionRelativePath, isExtensionRecord } from './extension-validation'

export const EXTENSION_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u

export function parseExtensionSemver(value: string): readonly [number, number, number] | null {
  const match = EXTENSION_SEMVER_RE.exec(value.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const
}

/** Compares major.minor.patch tuples; returns <0 if left < right, 0 if equal, >0 if left > right, or null if either is unparseable. */
export function compareExtensionSemver(left: string, right: string): number | null {
  const a = parseExtensionSemver(left)
  const b = parseExtensionSemver(right)
  if (!a || !b) return null
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!
  }
  return 0
}

export function isMajorSemverBump(currentVersion: string, nextVersion: string): boolean {
  const current = parseExtensionSemver(currentVersion)
  const next = parseExtensionSemver(nextVersion)
  if (!current || !next) return false
  return next[0] > current[0]
}

export function parseExtensionMinHostVersion(value: unknown): string {
  if (typeof value !== 'string' || !parseExtensionSemver(value)) {
    invalid('Extension minHostVersion must be a valid SemVer string (e.g. "0.1.0").')
  }
  return value.trim().replace(/^v/iu, '')
}

function invalid(message: string): never {
  throw new ExtensionOperationError('invalid_manifest', message)
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) invalid(`Extension ${field} must be a non-empty string.`)
  return value
}

function description(value: unknown): { description?: string } {
  if (value === undefined) return {}
  if (typeof value !== 'string') invalid('Extension description must be a string.')
  return { description: value }
}

export const EXTENSION_ICON_EXTENSIONS = new Set(['.svg', '.png', '.webp', '.jpg', '.jpeg', '.ico', '.avif', '.gif'])

/** Normalize author resource paths, without relaxing the internal storage-path validator. */
function manifestResourcePath(value: unknown): string {
  if (typeof value !== 'string' || /[\\:\u0000-\u001f\u007f?#]/u.test(value) || value.startsWith('/')) return extensionRelativePath(value)
  const trimmed = value.trim().replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  return extensionRelativePath(path.posix.normalize(trimmed).replace(/\/+$/u, ''))
}

export function parseExtensionIconPath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) invalid('Extension icon must be a non-empty string.')
  const normalized = manifestResourcePath(value)
  const lowerNormalized = normalized.toLowerCase()
  if (
    ['.hbs', '.codex-plugin', '.cursor-plugin', '.claude-plugin', '.plugin'].includes(lowerNormalized.split('/')[0])
    || lowerNormalized.startsWith('.github/plugin/')
    || lowerNormalized.startsWith('.agents/plugins/')
  ) {
    throw new ExtensionOperationError('invalid_package_path', 'Host extension manifests cannot be exposed as plugin icons.')
  }
  if (!EXTENSION_ICON_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase())) {
    invalid('Extension icon must be an SVG, PNG, WebP, JPEG, AVIF, GIF or ICO image file.')
  }
  return normalized
}

function reportContributionError(diagnostics: ExtensionDiagnostic[], component: string, error: unknown, severity: ExtensionDiagnostic['severity'] = 'error') {
  diagnostics.push({ component, severity, code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
    message: error instanceof Error ? error.message : String(error) })
}

function entries<T extends { id: string }>(value: unknown, field: string, parse: (entry: Record<string, unknown>) => T, diagnostics?: ExtensionDiagnostic[], severity: ExtensionDiagnostic['severity'] = 'error', isolate?: (entry: Record<string, unknown>) => boolean): T[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    const message = `Extension ${field} must be an array.`
    if (!diagnostics || isolate) invalid(message)
    reportContributionError(diagnostics, field, new Error(message), severity)
    return []
  }
  const result: T[] = []
  const ids = new Set<string>()
  for (const entry of value) {
    try {
      if (!isExtensionRecord(entry)) invalid(`Extension ${field} contains an invalid entry.`)
      const parsed = parse(entry)
      if (ids.has(parsed.id)) invalid(`Extension ${field} contains a duplicate id: ${parsed.id}.`)
      ids.add(parsed.id)
      result.push(parsed)
    } catch (error) {
      if (!diagnostics || isolate && (!isExtensionRecord(entry) || !isolate(entry))) throw error
      reportContributionError(diagnostics, `${field}:${isExtensionRecord(entry) && typeof entry.id === 'string' ? entry.id : '?'}`, error, severity)
    }
  }
  return result
}

function regexContributions(raw: unknown, diagnostics: ExtensionDiagnostic[]) {
  if (raw === undefined) return {}
  return { regexRulePacks: entries(raw, 'regexRulePacks', (entry): RegexRulePackContribution => {
    const header = { ...entry, rules: [] }
    const parsed = readRegexRulesSettings({ packs: [header] })
    const pack = parsed.packs[0]
    if (!pack || parsed.diagnostics.length) invalid(parsed.diagnostics[0]?.message ?? 'Invalid regex rule pack.')
    const rules = entries(entry.rules, 'regexRulePacks:' + pack.id, item => {
      const candidate = readRegexRulesSettings({ packs: [{ ...header, rules: [item] }] })
      const rule = candidate.packs[0]?.rules[0]
      if (!rule || candidate.diagnostics.length) invalid(candidate.diagnostics[0]?.message ?? 'Invalid regex rule.')
      return rule
    }, diagnostics, 'warning')
    return { id: pack.id, name: pack.name, description: pack.description, defaultEnabled: entry.defaultEnabled !== false, scope: pack.scope, rules }
  }, diagnostics, 'warning') }
}

function quickActions(entry: Record<string, unknown>) {
  if (entry.quickActions === undefined) return {}
  if (!Array.isArray(entry.quickActions)) invalid('quickActions must be an array.')
  return { quickActions: readQuickActions(entry.quickActions) }
}

function parseCommand(raw: unknown): ExtensionCommand {
  if (!isExtensionRecord(raw)) invalid('Extension action command is required.')
  if (raw.type === 'open-app') {
    return readSurfaceCommand(raw) ?? invalid('Invalid open-app command or parameters.')
  }
  if (raw.type === 'open-popover') {
    const { width, height } = raw
    if (width !== undefined && (typeof width !== 'number' || !Number.isFinite(width))) invalid('Popover width must be a finite number.')
    if (height !== undefined && (typeof height !== 'number' || !Number.isFinite(height))) invalid('Popover height must be a finite number.')
    return { type: 'open-popover', appId: text(raw.appId, 'app id'),
      ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }) }
  }
  if (raw.type === 'insert-draft' && typeof raw.text === 'string') {
    return { type: 'insert-draft', text: raw.text }
  }
  throw new ExtensionOperationError('unsupported_contribution', 'This HBS version does not support that extension command.')
}

function iconMode(entry: Record<string, unknown>) {
  if (entry.iconMode === undefined) return {}
  if (entry.iconMode !== 'mask') invalid('Unknown iconMode.')
  return { iconMode:'mask' as const }
}
function parseAction(entry: Record<string, unknown>): ExtensionActionContribution {
  const id = text(entry.id, 'action id')
  const label = text(entry.label, 'action label')
  const placement = entry.placement
  if (placement !== 'context-bar' && placement !== 'composer-menu' && placement !== 'composer-bar' && placement !== 'activity-bar') {
    throw new ExtensionOperationError('unsupported_contribution', 'This HBS version does not support that action placement.')
  }
  const allowed=entry.allowedPlacements
  if (allowed!==undefined && (!Array.isArray(allowed) || allowed.some(item => !['bar','menu','more','hidden'].includes(item))
    || new Set(allowed).size!==allowed.length || !allowed.includes(placement==='composer-bar'?'bar':placement==='composer-menu'?'menu':'hidden'))) invalid('Invalid composer placements.')
  return { id, label, placement, ...(allowed ? {allowedPlacements:[...allowed.filter(item=>item!=='hidden'),'hidden']} : {}), ...iconMode(entry), ...quickActions(entry), ...description(entry.description), command: parseCommand(entry.command) }
}

export function normalizeExtensionCommandId(value: unknown): string {
  const id = text(value, 'command or agent id').normalize('NFKC').trim().toLowerCase()
  if (!id || /[/\\\s\u0000-\u001f\u007f]/u.test(id) || id.split(':').includes('')) {
    invalid('A command or agent id must contain non-empty names separated by colons, without spaces or slashes.')
  }
  return id
}

function parseSlashAction(raw: unknown, apps: ReadonlySet<string>, hostChatApps?: ReadonlySet<string>): ExtensionSlashCommandContribution['action'] {
  if (!isExtensionRecord(raw)) invalid('Extension slash command action is required.')
  switch (raw.type) {
    case 'prompt-template': {
      if (raw.submit !== undefined && typeof raw.submit !== 'boolean') invalid('Slash command submit must be boolean.')
      return { type: raw.type, template: text(raw.template, 'command template'), ...(raw.submit === undefined ? {} : { submit: raw.submit }) }
    }
    case 'open-app': {
      const appId = text(raw.appId, 'command appId')
      if (!apps.has(appId)) invalid('Slash command references an app that is not declared in this bundle.')
      if (raw.presentation !== undefined && raw.presentation !== 'workspace' && raw.presentation !== 'popover') {
        invalid('Slash command presentation must be workspace or popover.')
      }
      if (raw.presentation === 'popover' && hostChatApps?.has(appId)) {
        invalid('Host-rendered chat apps cannot open in a popover.')
      }
      return { type: raw.type, appId, ...(raw.presentation === undefined ? {} : { presentation: raw.presentation }) }
    }
    case 'host-action': {
      const { target } = raw
      if (target !== 'session.compact' && target !== 'session.clear' && target !== 'workbench.toggle-dock' && target !== 'workbench.open-settings') {
        invalid('Unsupported slash command host action.')
      }
      return { type: raw.type, target }
    }
    default: return invalid('Unsupported slash command action.')
  }
}

function parseSlashCommand(entry: Record<string, unknown>, apps: ReadonlySet<string>, hostChatApps?: ReadonlySet<string>): ExtensionSlashCommandContribution {
  if (entry.aliases !== undefined && !Array.isArray(entry.aliases)) invalid('Slash command aliases must be an array.')
  if (entry.argumentHint !== undefined && typeof entry.argumentHint !== 'string') invalid('Slash command argumentHint must be a string.')
  return {
    id: normalizeExtensionCommandId(entry.id),
    label: text(entry.label, 'command label'),
    ...description(entry.description),
    ...(entry.argumentHint === undefined ? {} : { argumentHint: entry.argumentHint }),
    ...(entry.aliases === undefined ? {} : { aliases: [...new Set(entry.aliases.map(normalizeExtensionCommandId))] }),
    action: parseSlashAction(entry.action, apps, hostChatApps),
  }
}

function parseAgent(entry: Record<string, unknown>): ExtensionAgentContribution {
  const { thinkingTier, inputBudgetTokens, contextTurns } = entry
  if (thinkingTier !== undefined && thinkingTier !== 'off' && thinkingTier !== 'low' && thinkingTier !== 'mid'
    && thinkingTier !== 'high' && thinkingTier !== 'xhigh' && thinkingTier !== 'max') invalid('Invalid agent thinkingTier.')
  if (inputBudgetTokens !== undefined && (typeof inputBudgetTokens !== 'number' || !Number.isSafeInteger(inputBudgetTokens) || inputBudgetTokens < 1)) {
    invalid('Agent inputBudgetTokens must be a positive integer.')
  }
  if (contextTurns !== undefined && (typeof contextTurns !== 'number' || !Number.isSafeInteger(contextTurns) || contextTurns < 0)) {
    invalid('Agent contextTurns must be a non-negative integer.')
  }
  if (typeof entry.entry !== 'string' || entry.entry.split('/').includes('..')) invalid('Agent entry must be inside the bundle.')
  const file = manifestResourcePath(entry.entry)
  if (path.posix.extname(file).toLowerCase() !== '.md') invalid('Agent entry must be a Markdown file.')
  if (typeof entry.description !== 'string') invalid('Agent description must be a string.')
  return {
    id: normalizeExtensionCommandId(entry.id),
    name: text(entry.name, 'agent name'),
    description: entry.description,
    entry: file,
    ...(thinkingTier === undefined ? {} : { thinkingTier }),
    ...(inputBudgetTokens === undefined ? {} : { inputBudgetTokens }),
    ...(contextTurns === undefined ? {} : { contextTurns }),
  }
}

function parseWidget(entry: Record<string, unknown>): ExtensionWidgetContribution {
  const id = text(entry.id, 'widget id')
  const label = text(entry.label, 'widget label')
  const placement = entry.placement
  if (placement !== 'context-bar' && placement !== 'activity-bar' && placement !== 'composer-bar') {
    throw new ExtensionOperationError('unsupported_contribution', 'This HBS version does not support that widget placement.')
  }
  const { hostBinding, variant } = entry
  if (variant !== undefined && variant !== 'pill' && variant !== 'ring' && variant !== 'meter' && variant !== 'dot') {
    invalid('Unsupported widget variant.')
  }
  if (hostBinding !== undefined && hostBinding !== 'session.context-usage' && hostBinding !== 'session.rate-limit'
    && hostBinding !== 'workspace.git-status' && hostBinding !== 'mcp.connected-count') invalid('Unsupported widget telemetry source.')
  if (hostBinding !== undefined && entry.stateBinding !== undefined) invalid('A widget may use only one of stateBinding and hostBinding.')
  let value: string | undefined
  if (entry.value !== undefined) {
    if (typeof entry.value !== 'string' || /[\0\r\n]/u.test(entry.value)) {
      invalid('Extension widget value must be a single-line string.')
    }
    value = entry.value
  }
  let stateBinding: ExtensionWidgetContribution['stateBinding']
  if (entry.stateBinding !== undefined) {
    if (!isExtensionRecord(entry.stateBinding)) invalid('Extension widget stateBinding must be an object.')
    stateBinding = {
      appId: text(entry.stateBinding.appId, 'widget stateBinding.appId'),
      stateKey: text(entry.stateBinding.stateKey, 'widget stateBinding.stateKey'),
      ...(entry.stateBinding.progressKey === undefined ? {} : { progressKey: text(entry.stateBinding.progressKey, 'widget stateBinding.progressKey') }),
      ...(entry.stateBinding.quickActionsKey === undefined ? {} : { quickActionsKey: text(entry.stateBinding.quickActionsKey, 'quickActionsKey') }),
      ...(entry.stateBinding.toneKey === undefined ? {} : { toneKey: text(entry.stateBinding.toneKey, 'widget stateBinding.toneKey') }),
    }
  }
  let tone: ExtensionWidgetTone | undefined
  if (entry.tone !== undefined) {
    if (entry.tone !== 'neutral' && entry.tone !== 'accent' && entry.tone !== 'success' && entry.tone !== 'warning') {
      invalid('Extension widget tone must be neutral, accent, success or warning.')
    }
    tone = entry.tone
  }
  const command = entry.command === undefined ? undefined : parseCommand(entry.command)
  return {
    id,
    label,
    placement,
    ...iconMode(entry), ...quickActions(entry),
    ...description(entry.description),
    ...(value !== undefined ? { value } : {}),
    ...(variant ? { variant } : {}),
    ...(hostBinding ? { hostBinding } : stateBinding ? { stateBinding } : {}),
    ...(tone ? { tone } : {}),
    ...(command ? { command } : {}),
  }
}

function parseInferenceEngine(entry: Record<string, unknown>) {
  const manifest = manifestResourcePath(entry.manifest)
  const sha256 = text(entry.sha256, 'sha256')
  if (!manifest.endsWith('.json') || !/^[a-f0-9]{64}$/u.test(sha256)
    || Object.keys(entry).some(key => !['id', 'manifest', 'sha256'].includes(key))) invalid('Invalid inference engine reference.')
  return { id: surfaceId(entry.id), manifest, sha256 }
}

function parseModalityProvider(entry: Record<string, unknown>): HbsPluginModalityProvider {
  const kinds = (raw: unknown) => {
    if (!Array.isArray(raw) || !raw.length || !raw.every((v): v is 'tts' | 'stt' | 'image' | 'video' | 'model3d' => ['tts','stt','image','video','model3d'].includes(v))) invalid('Invalid provider modalities.')
    return [...new Set(raw)]
  }
  const item = (value: Record<string, unknown>) => ({ id: text(value.id, 'id'), label: text(value.label, 'label') })
  if (entry.local !== undefined && typeof entry.local !== 'boolean') invalid('Invalid local provider flag.')
  const capabilities: Record<string, boolean> = {}
  if (entry.capabilities !== undefined) {
    if (!isExtensionRecord(entry.capabilities)) invalid('Invalid modality capabilities.')
    for (const [key, flag] of Object.entries(entry.capabilities)) {
      if (!['voiceCloning','wordTimings','acousticEvents','imageReferences','firstLastFrameVideo'].includes(key) || typeof flag !== 'boolean') invalid('Invalid modality capability.')
      capabilities[key] = flag
    }
  }
  return { id: surfaceId(entry.id), label: text(entry.label, 'label'), ...description(entry.description), modalities: kinds(entry.modalities),
    mcpServer: surfaceId(entry.mcpServer), ...(entry.local !== undefined && { local: entry.local }),
    ...(entry.models !== undefined && { models: entries(entry.models, 'models', model => ({ ...item(model), ...(model.modalities !== undefined && { modalities: kinds(model.modalities) }) })) }),
    ...(entry.voices !== undefined && { voices: entries(entry.voices, 'voices', item) }),
    ...(entry.capabilities !== undefined && { capabilities }) }
}

function parseProviderAdapter(entry: Record<string, unknown>): ExtensionProviderAdapterContribution {
  if (!isProviderAdapterIdPart(entry.id)) invalid('Provider adapter id must be a single name without spaces, slashes or colons.')
  if (!isProviderAdapterBaseProtocol(entry.baseProtocol)) invalid('Unsupported provider adapter base protocol.')
  if (entry.declarative === undefined && entry.script === undefined && entry.catalog === undefined) invalid('Provider adapter requires declarative rules, a catalog or a script.')
  let catalog: ExtensionProviderAdapterContribution['catalog']
  if (entry.catalog !== undefined) {
    try { catalog = parseProviderAdapterCatalog(entry.catalog) }
    catch (error) { invalid(error instanceof Error ? error.message : 'Invalid provider adapter catalog.') }
  }
  let script: string | undefined
  if (entry.script !== undefined) {
    if (typeof entry.script !== 'string' || entry.script.split('/').includes('..')) invalid('Provider adapter script must be inside the package.')
    script = manifestResourcePath(entry.script)
    if (path.posix.extname(script).toLowerCase() !== '.js') invalid('Provider adapter script must be a JavaScript (.js) file.')
  }
  let declarative: ExtensionProviderAdapterContribution['declarative']
  if (entry.declarative !== undefined) {
    if (!isExtensionRecord(entry.declarative)) invalid('Provider adapter declarative rules must be an object.')
    const { extraBody, omitParameters, outputLimitField, reasoningFieldMap, toolSchemaPolicy } = entry.declarative
    if (extraBody !== undefined && !isJsonObject(extraBody)) invalid('Provider adapter extraBody must be a JSON object.')
    if (omitParameters !== undefined && !Array.isArray(omitParameters)) invalid('Provider adapter omitParameters must be an array.')
    if (reasoningFieldMap !== undefined && !isExtensionRecord(reasoningFieldMap)) invalid('Provider adapter reasoningFieldMap must be an object.')
    if (toolSchemaPolicy !== undefined && !isExtensionRecord(toolSchemaPolicy)) invalid('Provider adapter toolSchemaPolicy must be an object.')
    const reasoning: Record<string, string> = {}
    if (reasoningFieldMap) for (const key of ['requestField', 'responseDeltaField', 'responseMessageField']) {
      if (reasoningFieldMap[key] !== undefined) reasoning[key] = text(reasoningFieldMap[key], 'reasoning field')
    }
    const policy: Record<string, boolean> = {}
    if (toolSchemaPolicy) for (const key of ['stripStrict', 'stripDollarSchema', 'stripAdditionalProperties']) {
      const value = toolSchemaPolicy[key]
      if (value === undefined) continue
      if (typeof value !== 'boolean') invalid('Provider adapter tool schema flags must be boolean.')
      policy[key] = value
    }
    declarative = {
      ...(outputLimitField === undefined ? {} : { outputLimitField: text(outputLimitField, 'output limit field') }),
      ...(extraBody ? { extraBody: cloneFrozenJsonValue(extraBody) } : {}),
      ...(omitParameters ? { omitParameters: [...new Set(omitParameters.map(item => text(item, 'omitted parameter')))] } : {}),
      ...(reasoningFieldMap ? { reasoningFieldMap: reasoning } : {}),
      ...(toolSchemaPolicy ? { toolSchemaPolicy: policy } : {}),
    }
  }
  return { id: entry.id, label: text(entry.label, 'provider adapter label'), ...description(entry.description), baseProtocol: entry.baseProtocol,
    ...(catalog && { catalog }),
    ...(script === undefined ? {} : { script }), ...(declarative === undefined ? {} : { declarative }) }
}

function publicSettingEntries(value: unknown, diagnostics?: ExtensionDiagnostic[]): unknown {
  const sensitive = sensitiveDeclaredSettingIds(value)
  for (const id of sensitive) {
    diagnostics?.push({ component: `settings:${id}`, severity: 'warning', code: 'sensitive_user_config_omitted', message: 'Sensitive plugin setting was omitted.' })
  }
  return sensitive.size && Array.isArray(value)
    ? value.filter(item => !isExtensionRecord(item) || typeof item.id !== 'string' || !sensitive.has(item.id.trim()))
    : value
}

function parseAssistantExtensions(raw: unknown, apps: ReadonlySet<string>, diagnostics: ExtensionDiagnostic[]): Pick<ExtensionContributions, 'assistantExtensions'> {
  if (raw === undefined) return {}
  if (!isExtensionRecord(raw)) {
    reportContributionError(diagnostics, 'assistantExtensions', new Error('assistantExtensions must be an object.'))
    return {}
  }
  const id = (entry: Record<string, unknown>) => normalizeExtensionCommandId(entry.id)
  const optional = (value: unknown, field: string) => value === undefined ? undefined : text(value, field)
  const list = (value: unknown, field: string) => {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) invalid(field + ' must be an array.')
    return value.map(item => text(item, field))
  }
  const flag = (value: unknown) => {
    if (value !== undefined && typeof value !== 'boolean') invalid('Expected a boolean.')
    return value
  }
  const appId = (value: unknown) => {
    const key = text(value, 'appId')
    if (!apps.has(key)) invalid('The referenced app must belong to this package.')
    return key
  }
  const provider = (entry: Record<string, unknown>) => ({ id: id(entry), name: text(entry.name, 'name'), ...description(entry.description),
    ...(entry.settingsAppId === undefined ? {} : { settingsAppId: appId(entry.settingsAppId) }) })
  const read = <T extends { id: string }>(key: string, parse: (entry: Record<string, unknown>) => T) =>
    entries(raw[key], 'assistantExtensions.' + key, parse, diagnostics)
  return { assistantExtensions: {
    predictionDirections: read('predictionDirections', entry => {
      if (Object.keys(entry).some(key => !['id', 'title', 'directionHint', 'count'].includes(key))) invalid('Expected a static prediction direction.')
      const count = entry.count
      if (count !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1)) invalid('Invalid prediction count.')
      return { id: id(entry), title: text(entry.title, 'title'), directionHint: text(entry.directionHint, 'directionHint'),
        ...(count !== undefined && { count }) }
    }),
    specialists: read('specialists', entry => {
      const tier = entry.preferredThinkingTier
      if (tier !== undefined && tier !== 'off' && tier !== 'low' && tier !== 'mid' && tier !== 'high') invalid('Invalid specialist thinking tier.')
      return { id: id(entry), name: text(entry.name, 'name'), description: text(entry.description, 'description'),
        voice: optional(entry.voice,'voice'), model: optional(entry.model,'model'), enabledSkills:list(entry.enabledSkills,'enabledSkills'),
        defaultWorkspacePath:entry.defaultWorkspacePath === null ? null : optional(entry.defaultWorkspacePath,'defaultWorkspacePath'),
        systemPrompt: optional(entry.systemPrompt, 'systemPrompt'), allowedTools: list(entry.allowedTools, 'allowedTools'),
        mcpServers: list(entry.mcpServers, 'mcpServers'), preferredThinkingTier: tier, icon: optional(entry.icon, 'icon'),
        promptPath: entry.promptPath === undefined ? undefined : extensionRelativePath(entry.promptPath) }
    }),
    routineTemplates: read('routineTemplates', entry => {
      const timing = entry.suggestedTiming
      let suggestedTiming: import('@hongbaoshu/frontend-api/plugin').HbsAssistantRoutineTemplate['suggestedTiming']
      if (timing !== undefined) {
        if (!isExtensionRecord(timing) || (timing.kind !== 'daily' && timing.kind !== 'interval' && timing.kind !== 'once')) invalid('Invalid suggested timing.')
        const { everyMs, weekdays } = timing
        if (everyMs !== undefined && (typeof everyMs !== 'number' || !Number.isSafeInteger(everyMs) || everyMs <= 0)) invalid('Invalid interval.')
        if (weekdays !== undefined && (!Array.isArray(weekdays) || weekdays.some(day => !Number.isInteger(day) || day < 1 || day > 7))) invalid('Invalid weekdays.')
        suggestedTiming = { kind: timing.kind, time: optional(timing.time, 'time'), weekdays, everyMs }
      }
      return { id: id(entry), title: text(entry.title, 'title'), prompt: text(entry.prompt, 'prompt'), ...description(entry.description), suggestedTiming,
        specialistId: optional(entry.specialistId, 'specialistId'), watchMode: flag(entry.watchMode), callOnTrigger: flag(entry.callOnTrigger) }
    }),
    stickers: read('stickers', entry => ({ id: id(entry), name: text(entry.name, 'name'), path: extensionRelativePath(entry.path) })),
    telephonyProviders: read('telephonyProviders', entry => ({ ...provider(entry), mcpServer: optional(entry.mcpServer, 'mcpServer') })),
    cards: read('cards', entry => {
      const action = parseCommand(entry.action)
      if (action.type === 'insert-draft') invalid('Expected an app action.')
      appId(action.appId)
      return { id: id(entry), title: text(entry.title, 'title'), ...description(entry.description), pillLabel: optional(entry.pillLabel, 'pillLabel'), action }
    }),
  } }
}

function parseSetting(entry: Record<string, unknown>): ExtensionSettingContribution {
  const base = { id: text(entry.id, 'setting id'), label: text(entry.label, 'setting label'), ...description(entry.description) }
  if (entry.type === 'boolean' && typeof entry.default === 'boolean') return { ...base, type: 'boolean', default: entry.default }
  if (entry.type === 'string' && typeof entry.default === 'string') return { ...base, type: 'string', default: entry.default }
  if (entry.type === 'number' && typeof entry.default === 'number' && Number.isFinite(entry.default)) {
    return { ...base, type: 'number', default: entry.default }
  }
  if (entry.type === 'choice' && typeof entry.default === 'string' && Array.isArray(entry.options)) {
    const seen = new Set<string>()
    const options = entry.options.map((option) => {
      if (!isExtensionRecord(option) || typeof option.value !== 'string') invalid('Extension choice option is invalid.')
      if (seen.has(option.value)) invalid('Extension choice options must have distinct values.')
      seen.add(option.value)
      return { value: option.value, label: text(option.label, 'choice label') }
    })
    if (!seen.has(entry.default)) invalid('Extension choice default must match an option.')
    return { ...base, type: 'choice', default: entry.default, options }
  }
  if (!['boolean', 'string', 'number', 'choice'].includes(String(entry.type))) {
    throw new ExtensionOperationError('unsupported_contribution', 'This HBS version does not support that setting type.')
  }
  return invalid('Extension setting default does not match its type.')
}

function surfaceId(value: unknown) {
  if (typeof value !== 'string' || !/^[a-z0-9_.-]+$/iu.test(value)) invalid('Invalid surface identifier.')
  return value
}
function parseSlot(entry: Record<string, unknown>): NonNullable<ExtensionContributions['surfaceSlots']>[number] {
  const { cardinality } = entry
  if (cardinality !== undefined && cardinality !== 'single' && cardinality !== 'multiple') invalid('Invalid surface cardinality.')
  return { id: surfaceId(entry.id), label: text(entry.label, 'slot label'), contract: text(entry.contract, 'slot contract'), ...description(entry.description), ...(cardinality ? { cardinality } : {}) }
}
function parseView(entry: Record<string, unknown>): NonNullable<ExtensionContributions['surfaceViews']>[number] {
  const { kind, targetSlot, replacesViewId, metadata } = entry
  if (kind !== 'app-frame' && kind !== 'style-pack') invalid('Unknown surface view kind.')
  if (typeof targetSlot !== 'string' || !/^[a-z0-9_.-]+:[a-z0-9_.-]+$/iu.test(targetSlot)) invalid('Invalid targetSlot.')
  if (replacesViewId !== undefined && (typeof replacesViewId !== 'string' || !/^(?:[a-z0-9_.-]+:)?[a-z0-9_.-]+$/iu.test(replacesViewId))) invalid('Invalid replacement reference.')
  if (metadata !== undefined && !isJsonObject(metadata)) invalid('Invalid surface view metadata.')
  const file = manifestResourcePath(entry.entry)
  if ((kind === 'app-frame' ? !/\.html?$/iu.test(file) : !/\.css$/iu.test(file)) || /^runtime\//iu.test(file)) invalid('Invalid surface file.')
  if (entry.resourceRoots !== undefined && !Array.isArray(entry.resourceRoots)) invalid('Invalid view resource roots.')
  const resourceRoots = entry.resourceRoots?.map(root => root === '.' ? '.' : manifestResourcePath(root))
  if (resourceRoots?.some(root => /^(?:runtime|\.hbs|\.codex-plugin|\.claude-plugin|\.cursor-plugin)(?:\/|$)/iu.test(root))) invalid('Private surface resource root.')
  return { id: surfaceId(entry.id), title: text(entry.title, 'view title'), contract: text(entry.contract, 'view contract'), targetSlot,
    kind, entry: file, ...description(entry.description), ...(entry.icon === undefined ? {} : { icon: parseExtensionIconPath(entry.icon) }),
    ...(resourceRoots ? { resourceRoots } : {}), ...(metadata ? { metadata } : {}), ...(replacesViewId ? { replacesViewId } : {}) }
}
function parseSurfaces(source: Record<string, unknown>, diagnostics?: ExtensionDiagnostic[]) {
  return { ...(source.surfaceSlots === undefined ? {} : { surfaceSlots: entries(source.surfaceSlots, 'surfaceSlots', parseSlot, diagnostics) }),
    ...(source.surfaceViews === undefined ? {} : { surfaceViews: entries(source.surfaceViews, 'surfaceViews', parseView, diagnostics) }) }
}

function parseApp(entry: Record<string, unknown>): ExtensionAppContribution {
  if (entry.placement !== undefined && entry.placement !== 'page' && entry.placement !== 'surface' && entry.placement !== 'workspace') {
    throw new ExtensionOperationError('unsupported_contribution', 'This HBS version does not support that app placement.')
  }
  if (entry.scope !== undefined && entry.scope !== 'workspace' && entry.scope !== 'workbench') invalid('Invalid app scope.')
  if (entry.chrome !== undefined && entry.chrome !== 'default' && entry.chrome !== 'frameless') invalid('Invalid app chrome.')
  if (entry.closeHandshake !== undefined && typeof entry.closeHandshake !== 'boolean') invalid('Invalid app close handshake.')
  if (entry.sidebarSync !== undefined && typeof entry.sidebarSync !== 'boolean') invalid('Invalid app sidebarSync flag.')
  if (entry.hostSurface !== undefined) {
    if (entry.hostSurface !== 'chat') {
      throw new ExtensionOperationError('unsupported_contribution', 'This HBS version does not support that app hostSurface.')
    }
    if (entry.placement !== undefined && entry.placement !== 'workspace') {
      invalid('A hostSurface: "chat" app must use workspace placement.')
    }
    if (entry.entry !== undefined || entry.resourceRoots !== undefined || entry.requirements !== undefined || entry.capabilities !== undefined) {
      invalid('A hostSurface: "chat" app cannot declare an iframe entry, resourceRoots, requirements, or capabilities.')
    }
    const sessionProfile = text(entry.sessionProfile, 'app sessionProfile').trim()
    let workspaceSlot: string | undefined
    if (entry.workspaceSlot !== undefined) {
      workspaceSlot = text(entry.workspaceSlot, 'app workspaceSlot').trim()
      if (/[\0\s]/u.test(workspaceSlot)) invalid('App workspaceSlot cannot contain whitespace.')
    }
    let starterPrompts: string[] | undefined
    if (entry.starterPrompts !== undefined) {
      if (!Array.isArray(entry.starterPrompts)) invalid('App starterPrompts must be an array.')
      starterPrompts = entry.starterPrompts.map(item => text(item, 'app starterPrompt').trim()).filter(Boolean)
    }
    return {
      id: text(entry.id, 'app id'),
      title: text(entry.title, 'app title'),
      ...description(entry.description),
      hostSurface: 'chat',
      placement: 'workspace',
      sessionProfile,
      ...(workspaceSlot ? { workspaceSlot } : {}),
      ...(starterPrompts?.length ? { starterPrompts } : {}),
      ...(entry.scope ? { scope: entry.scope } : {}),
      ...(entry.chrome ? { chrome: entry.chrome } : {}),
      ...(entry.sidebarSync !== undefined ? { sidebarSync: entry.sidebarSync } : {}),
    }
  }
  if (entry.sessionProfile !== undefined || entry.workspaceSlot !== undefined || entry.starterPrompts !== undefined) {
    invalid('Iframe apps cannot declare hostSurface: "chat" sessionProfile, workspaceSlot, or starterPrompts.')
  }
  let resourceRoots: string[] | undefined
  let capabilities: ExtensionAppContribution['capabilities']
  if (entry.capabilities !== undefined) invalid('Declare app capabilities using requirements.')
  let requirements: readonly ExtensionCapabilityRequirement[] | undefined
  if (entry.requirements !== undefined) {
    if (!Array.isArray(entry.requirements)) invalid('App requirements must be an array.')
    const seen = new Set<string>()
    requirements = entry.requirements.map(value => {
      if (!isExtensionRecord(value) || typeof value.capability !== 'string' || value.optional !== undefined && typeof value.optional !== 'boolean') return invalid('App requirement is invalid.')
      const capability = value.capability, access = value.access
      const modalities = capability === 'modalityV1' && Array.isArray(value.modalities)
        && value.modalities.every((kind): kind is HbsPluginModalityKind => kind === 'tts' || kind === 'stt' || kind === 'live-voice' || kind === 'image' || kind === 'video' || kind === 'model3d')
        ? [...new Set(value.modalities)] : undefined
      if (value.providers !== undefined && (capability !== 'connectionsV1' || !Array.isArray(value.providers) ||
        !value.providers.every(p => ['google','microsoft','github','email','mcp'].includes(p)) || new Set(value.providers).size !== value.providers.length)) invalid('Invalid connection providers.')
      const purposes = value.purposes
      if (purposes !== undefined && (capability !== 'modelPickerV1' || !Array.isArray(purposes)
        || !purposes.length || !purposes.every(isModelPurpose) || new Set(purposes.map(p => p.id)).size !== purposes.length)) invalid('Invalid model picker purposes.')
      const accepted = (capability === 'modelPickerV1' || capability === 'commandPickerV1') && (access === 'request' || access === 'read')
        || capability === 'actionProposalsV1' && access === 'read-write'
        || (capability === 'connectionsV1' || capability === 'automationsV1' || capability === 'backgroundTasksV1' || capability === 'businessCapabilitiesV1') && (access === 'read' || access === 'read-write')
        || capability === 'modalityV1' && access === 'read-write' && !!modalities
        || ((capability === 'predictionV1' || capability === 'pluginServiceV1' || capability === 'surfaceSlotsV1') && (access === 'read' || access === 'read-write'))
        || ((capability === 'runtimePreviewV1' || capability === 'viewportSnapshotV1' || capability === 'agentRuntimeV1') && access === 'read-write')
        || (capability === 'assistantHubV1' || capability === 'documentsV1' || capability === 'fileLeasesV1' || capability === 'mediaPreviewV1' || capability === 'contextPolicyV1' || capability === 'browserV1' || capability === 'terminalV1' || capability === 'gitReviewV1' || capability === 'shellCustomizationV1' || capability === 'workspaceSlotsV1') && (access === 'read' || access === 'read-write')
        || capability === 'conversationDraftsV1' && access === 'attach-references' || capability === 'uiEnvironmentV1' && access === 'read'
        || capability === 'uiInteractionsV1' && access === 'request'
        || capability === 'workbenchV1' && access === 'self'
      if (capability === 'modalityV1' && !modalities) invalid('Invalid modalityV1 modalities.')
      if (!accepted && value.optional === true && capability !== 'modalityV1' && capability !== 'predictionV1' && capability !== 'modelPickerV1' && capability !== 'commandPickerV1') return null
      if (!accepted) throw new ExtensionOperationError('unsupported_contribution', 'This app requires an unsupported Host capability.')
      if (capability === 'agentRuntimeV1' && value.scope !== 'extension') invalid('agentRuntimeV1 requires extension scope.')
      if (value.server !== undefined && (capability !== 'pluginServiceV1' || typeof value.server !== 'string' || !value.server.trim())) invalid('Invalid service binding.')
      if (value.readOnlyTools !== undefined && (capability !== 'pluginServiceV1' || !Array.isArray(value.readOnlyTools) || !value.readOnlyTools.every(name => typeof name === 'string' && name.trim()))) invalid('Invalid read-only tool list.')
      const assistantScope = capability === 'assistantHubV1' || capability === 'conversationDraftsV1' || capability === 'workspaceSlotsV1'
      if (capability === 'assistantHubV1' && value.scope !== 'workbench') invalid('assistantHubV1 requires workbench scope.')
      if (value.scope !== undefined && !(capability === 'agentRuntimeV1' && value.scope === 'extension') && !(assistantScope && value.scope === 'workbench') && ((capability !== 'browserV1' && capability !== 'terminalV1') || (value.scope !== 'workspace' && value.scope !== 'workbench'))) {
        throw new ExtensionOperationError('unsupported_contribution', 'This capability does not support the requested resource scope.')
      }
      if (seen.has(capability)) return invalid('App capability requirements conflict.')
      seen.add(capability)
      capabilities = { ...capabilities, [capability]: modalities ?? access }
      return { capability, access, ...(purposes && { purposes }), ...(value.providers === undefined ? {} : {providers:[...value.providers]}), ...(modalities && { modalities }), ...(value.readOnlyTools === undefined ? {} : { readOnlyTools: [...new Set(value.readOnlyTools)] }), ...(value.server === undefined ? {} : { server: value.server }), ...(value.optional === undefined ? {} : { optional: value.optional }), ...(value.scope === undefined ? {} : { scope: value.scope }) } as ExtensionCapabilityRequirement
    }).filter((requirement): requirement is ExtensionCapabilityRequirement => requirement !== null)
  }
  if (entry.resourceRoots !== undefined) {
    if (!Array.isArray(entry.resourceRoots)) invalid('Extension app resourceRoots must be an array of relative directories.')
    resourceRoots = [...new Set(entry.resourceRoots.map(root => root === '.' || root === './' ? '.' : manifestResourcePath(root)))]
    if (resourceRoots.some((root) => ['runtime', '.hbs', '.codex-plugin', '.cursor-plugin', '.claude-plugin'].includes(root.split('/')[0].toLowerCase()))) {
      throw new ExtensionOperationError('invalid_package_path', 'Host extension manifests cannot be exposed as app static resources.')
    }
  }
  return {
    id: text(entry.id, 'app id'),
    title: text(entry.title, 'app title'),
    ...description(entry.description),
    entry: manifestResourcePath(entry.entry),
    ...(entry.scope ? { scope: entry.scope } : {}), ...(entry.chrome ? { chrome: entry.chrome } : {}),
    ...(entry.sidebarSync !== undefined ? { sidebarSync: entry.sidebarSync } : {}),
    ...(resourceRoots ? { resourceRoots } : {}),
    ...(entry.placement ? { placement: entry.placement } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(entry.closeHandshake !== undefined ? { closeHandshake: entry.closeHandshake } : {}),
    ...(requirements && { requirements: requirements.filter(item => item.capability !== 'fileLeasesV1' && item.capability !== 'connectionsV1' && item.capability !== 'actionProposalsV1' && item.capability !== 'automationsV1'),
      serviceRequirements: requirements.filter(item=>item.capability==='connectionsV1' || item.capability==='actionProposalsV1' || item.capability==='automationsV1'),
      fileLeaseRequirement: requirements.find(item => item.capability === 'fileLeasesV1') }),
  }
}

function parseControl(entry: Record<string, unknown>): ExtensionControlContribution {
  if (entry.placement !== 'composer-model-controls' || entry.capability !== 'contextPolicyV1') {
    throw new ExtensionOperationError('unsupported_contribution', 'This HBS version does not provide that UI control capability or position.')
  }
  return { id: text(entry.id, 'control id'), label: text(entry.label, 'control label'), placement: entry.placement, capability: entry.capability }
}

function isSafeThemeTokenValue(value: string): boolean {
  if (!value || value.length > 512) return false
  if (/[\u0000-\u001f\u007f;{}]/u.test(value)) return false
  // Decode CSS hex/char escapes before checking for CSS network/injection primitives.
  const decoded = value.replace(/\\(?:([0-9a-fA-F]{1,6})[\t\r\n\f ]?|(.))/gu, (_match, hex: string | undefined, literal: string | undefined) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    }
    return literal ?? ''
  })
  if (/(?:url|src|image-set|-webkit-image-set|expression)\s*\(/iu.test(decoded)) return false
  if (/@import\b|<\/style/iu.test(decoded)) return false
  return true
}

function parseTheme(entry: Record<string, unknown>): ExtensionThemeContribution {
  if (!isExtensionRecord(entry.tokens)) invalid('Extension theme tokens must be an object.')
  if (entry.baseTheme !== undefined && entry.baseTheme !== 'light' && entry.baseTheme !== 'dark' && entry.baseTheme !== 'paper' && entry.baseTheme !== 'eink') {
    throw new ExtensionOperationError('unsupported_contribution', 'This HBS version does not support that theme base.')
  }
  const tokens = Object.fromEntries(Object.entries(entry.tokens).map(([key, value]) => {
    if (!/^--[A-Za-z0-9_-]+$/u.test(key) || typeof value !== 'string' || !isSafeThemeTokenValue(value)) invalid('Extension theme token is invalid.')
    return [key, value]
  }))
  return { id: text(entry.id, 'theme id'), label: text(entry.label, 'theme label'), ...(entry.baseTheme ? { baseTheme: entry.baseTheme } : {}), tokens }
}

function parseStyle(entry: Record<string, unknown>): ExtensionStyleContribution {
  const id = text(entry.id, 'style id')
  if (typeof entry.path !== 'string' || !entry.path.trim()) invalid('Extension style path must be a non-empty string.')
  const normalizedPath = manifestResourcePath(entry.path)
  if (['.hbs', '.codex-plugin', '.cursor-plugin', '.claude-plugin'].includes(normalizedPath.split('/')[0].toLowerCase())) {
    throw new ExtensionOperationError('invalid_package_path', 'Host extension manifests cannot be exposed as plugin stylesheets.')
  }
  if (path.posix.extname(normalizedPath).toLowerCase() !== '.css') {
    invalid('Extension style path must be a .css file.')
  }
  const label = entry.label === undefined ? undefined : text(entry.label, 'style label')
  const enabledBySetting = entry.enabledBySetting === undefined ? undefined : text(entry.enabledBySetting, 'style enabledBySetting')
  return {
    id,
    path: normalizedPath,
    ...(label ? { label } : {}),
    ...description(entry.description),
    ...(enabledBySetting ? { enabledBySetting } : {}),
  }
}

function parseShellLayout(value: unknown): ExtensionShellLayoutContribution {
  if (!isExtensionRecord(value)) invalid('Extension shellLayout must be an object.')
  if (value.sidebarSide !== undefined && value.sidebarSide !== 'left' && value.sidebarSide !== 'right') {
    invalid('Extension shellLayout sidebarSide must be left or right.')
  }
  if (value.dockSide !== undefined && value.dockSide !== 'right' && value.dockSide !== 'bottom') {
    invalid('Extension shellLayout dockSide must be right or bottom.')
  }
  return {
    ...(value.sidebarSide ? { sidebarSide: value.sidebarSide } : {}),
    ...(value.dockSide ? { dockSide: value.dockSide } : {}),
  }
}

function parseControlOverlay(entry: Record<string, unknown>): ExtensionControlOverlayContribution {
  const id = text(entry.id, 'controlOverlay id').trim()
  const label = text(entry.label, 'controlOverlay label').trim()
  const desc = description(entry.description)
  for (const colorKey of ['primaryColor', 'activeColor', 'veilColor', 'cursorColor'] as const) {
    const rawColor = entry[colorKey]
    if (rawColor !== undefined && !isHexColorString(rawColor)) {
      invalid(`Extension controlOverlay ${colorKey} must be a #rrggbb hex color.`)
    }
  }
  for (const numKey of ['glowRadiusPx', 'breathingPeriodMs', 'shimmerPeriodMs', 'shimmerIntensity', 'veilOpacity'] as const) {
    const rawNum = entry[numKey]
    if (rawNum !== undefined && (typeof rawNum !== 'number' || !Number.isFinite(rawNum))) {
      invalid(`Extension controlOverlay ${numKey} must be a finite number.`)
    }
  }
  return normalizeControlOverlayThemePatch({
    ...entry,
    id,
    label,
    ...desc,
  })
}

function parseLanguagePackJsonPath(rawPath: unknown, field: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) invalid(`Extension languagePack ${field} must be a non-empty string.`)
  const normalizedPath = manifestResourcePath(rawPath)
  if (['.hbs', '.codex-plugin', '.cursor-plugin', '.claude-plugin'].includes(normalizedPath.split('/')[0].toLowerCase())) {
    throw new ExtensionOperationError('invalid_package_path', 'Host extension manifests cannot be exposed as language pack files.')
  }
  if (path.posix.extname(normalizedPath).toLowerCase() !== '.json') {
    invalid(`Extension languagePack ${field} must be a .json file.`)
  }
  return normalizedPath
}

function parseLanguagePack(entry: Record<string, unknown>): ExtensionLanguagePackContribution {
  const id = text(entry.id, 'languagePack id').trim()
  if (!EXTENSION_LOCALE_TAG_RE.test(id)) {
    invalid('Extension languagePack id must be a valid BCP-47 language tag.')
  }
  const label = text(entry.label, 'languagePack label').trim()
  if (!label) invalid('Extension languagePack label must not be blank.')
  const fallbackRaw = entry.fallbackLocale
  if (fallbackRaw !== undefined && !isAppLocale(fallbackRaw)) {
    invalid('Extension languagePack fallbackLocale must be a supported built-in locale.')
  }
  const messages = parseLanguagePackJsonPath(entry.messages, 'messages')
  const sourceOverrides = entry.sourceOverrides === undefined
    ? undefined
    : parseLanguagePackJsonPath(entry.sourceOverrides, 'sourceOverrides')
  let pluginMessages: Record<string, string> | undefined
  if (entry.pluginMessages !== undefined) {
    if (!isExtensionRecord(entry.pluginMessages)) invalid('Extension languagePack pluginMessages must be an object.')
    const mapped: Record<string, string> = {}
    for (const [pluginKey, pluginPath] of Object.entries(entry.pluginMessages)) {
      const cleanKey = text(pluginKey, 'languagePack pluginMessages key').trim()
      if (!cleanKey) invalid('Extension languagePack pluginMessages key must not be blank.')
      mapped[cleanKey] = parseLanguagePackJsonPath(pluginPath, `pluginMessages.${cleanKey}`)
    }
    if (Object.keys(mapped).length > 0) pluginMessages = mapped
  }
  return {
    id,
    label,
    ...description(entry.description),
    ...(isAppLocale(fallbackRaw) ? { fallbackLocale: fallbackRaw } : {}),
    messages,
    ...(sourceOverrides ? { sourceOverrides } : {}),
    ...(pluginMessages ? { pluginMessages } : {}),
  }
}

function strings(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) invalid(`Extension ${field} must be an array.`)
  return [...new Set(value.map((item) => text(item, field).trim()))]
}

function agentManagement(source: Record<string, unknown>, apps: ExtensionContributions['apps'], diagnostics?: ExtensionDiagnostic[]): Partial<ExtensionContributions> {
  const agentSurfaces = entries(source.agentSurfaces, 'agentSurfaces', row => {
    const id = text(row.id, 'agent app id')
    const app = apps.find(item => item.id === id)
    if (!app?.capabilities?.agentRuntimeV1 && !app?.capabilities?.assistantHubV1) invalid('Agent surfaces require a local agent runtime app.')
    const skillSlots = strings(row.skillSlots, 'agent skill slots')
    return { id, ...(skillSlots && { skillSlots }) }
  }, diagnostics)
  const resources: NonNullable<ExtensionContributions['capabilityManagement']>[number][] = []
  const input = source.capabilityManagement ?? []
  if (!Array.isArray(input)) invalid('Expected capabilityManagement array.')
  for (const row of input) {
    if (!isExtensionRecord(row)) invalid('Invalid capability management entry.')
    const { kind, availability, management, presentation, settingsApp } = row
    const id = text(row.id, 'local capability id')
    if (kind !== 'skill' && kind !== 'tool' && kind !== 'mcp'
      || availability !== undefined && availability !== 'public' && availability !== 'plugin'
      || management !== undefined && management !== 'host' && management !== 'plugin'
      || presentation !== undefined && presentation !== 'full' && presentation !== 'summary' && presentation !== 'plugin'
      || settingsApp !== undefined && typeof settingsApp !== 'string'
      || resources.some(item => item.kind === kind && item.id === id)) invalid('Invalid or duplicate capability management policy.')
    // A missing settings page must never promote a private resource to public.
    const app = apps.find(item => item.id === settingsApp && !item.hostSurface)
    if (!app && settingsApp !== undefined) diagnostics?.push({ component: 'capabilityManagement:' + id, severity: 'warning', code: 'invalid_manifest', message: 'Settings app unavailable.' })
    resources.push({ id, kind, ...(availability && { availability }), ...(management && { management }),
      ...(presentation && { presentation }), ...(app && { settingsApp: app.id }) })
  }
  return { ...(source.agentSurfaces !== undefined && { agentSurfaces }), ...(source.capabilityManagement !== undefined && { capabilityManagement: resources }) }
}

function parseSkillSlot(entry: Record<string, unknown>): SkillSlotContribution {
  if (entry.kind !== 'ui' && entry.kind !== 'agent') invalid('Extension skill slot kind must be ui or agent.')
  return { id: text(entry.id, 'skill slot id'), name: text(entry.name, 'skill slot name'), kind: entry.kind, ...description(entry.description) }
}

function parsePromptModule(entry: Record<string, unknown>): HbsPluginPromptModule {
  if (typeof entry.path !== 'string' || entry.path.split('/').includes('..')) invalid('Prompt module path must be inside the bundle.')
  const file = manifestResourcePath(entry.path)
  if (path.posix.extname(file).toLowerCase() !== '.md') invalid('Prompt module path must reference a Markdown file.')
  if (typeof entry.description !== 'string') invalid('Prompt module description must be a string.')
  if (entry.defaultEnabled !== undefined && typeof entry.defaultEnabled !== 'boolean') invalid('Prompt module defaultEnabled must be boolean.')
  const issue = promptModuleFieldIssue(entry)
  if (issue) invalid(issue)
  const tags = strings(entry.tags, 'prompt module tags')
  const modelMatchers = strings(entry.modelMatchers, 'prompt module modelMatchers')
  return { ...entry, id: text(entry.id, 'prompt module id').trim(), name: text(entry.name, 'prompt module name'), description: entry.description, path: file,
    ...(tags && { tags }), ...(modelMatchers && { modelMatchers }), ...(entry.defaultEnabled !== undefined && { defaultEnabled: entry.defaultEnabled }) }
}

function parseSessionProfile(entry: Record<string, unknown>, component: string, diagnostics: ExtensionDiagnostic[]): HbsWorkspaceSessionProfile {
  const profile: Record<string, unknown> = { ...entry }
  for (const key of ['promptModules', 'excludeBuiltinPromptModules', 'mcpServers', 'allowedMcpTools', 'defaultTags', 'skills'] as const) {
    const raw = entry[key]
    if (raw === undefined) continue
    if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string' || !item.trim())) {
      reportContributionError(diagnostics, component + '.' + key, new Error('Session profile entries must be non-empty strings.'), 'warning')
    }
    profile[key] = Array.isArray(raw) ? [...new Set(raw.filter((item): item is string => typeof item === 'string' && !!item.trim()).map(item => item.trim()))] : []
  }
  if (entry.envelopeMode !== undefined && entry.envelopeMode !== 'collab' && entry.envelopeMode !== 'autonomous' && entry.envelopeMode !== 'bare') invalid('Invalid session envelopeMode.')
  if (entry.inheritUserPreset !== undefined && entry.inheritUserPreset !== 'full' && entry.inheritUserPreset !== 'sampling-only' && entry.inheritUserPreset !== 'none') invalid('Invalid session inheritUserPreset.')
  if (entry.builtinTools !== undefined) {
    const policy = entry.builtinTools
    if (!isExtensionRecord(policy) || typeof policy.mode !== 'string' || !['inherit', 'none', 'allowlist', 'denylist'].includes(policy.mode)) invalid('Invalid builtin tools policy.')
    const tools = strings(policy.tools, 'builtinTools.tools')
    profile.builtinTools = { mode: policy.mode, ...(tools && { tools }) }
  }
  const compaction = entry.compaction
  if (compaction !== undefined && (!isExtensionRecord(compaction)
    || compaction.mode !== undefined && !isSessionCompactionMode(compaction.mode)
    || compaction.promptModule !== undefined && (typeof compaction.promptModule !== 'string' || !compaction.promptModule.trim())
    || compaction.keepRecentTurns !== undefined && (typeof compaction.keepRecentTurns !== 'number' || !Number.isSafeInteger(compaction.keepRecentTurns) || compaction.keepRecentTurns < 1))) {
    reportContributionError(diagnostics, component + '.compaction', new Error('Invalid session compaction profile.'), 'warning')
    delete profile.compaction
  }
  return profile
}

function parseNamedSessionProfile(entry: Record<string, unknown>, diagnostics: ExtensionDiagnostic[]): HbsPluginSessionProfile {
  const id = text(entry.id, 'session profile id').trim()
  return { ...parseSessionProfile(entry, `sessionProfiles:${id}`, diagnostics), id, name: text(entry.name, 'session profile name'), ...description(entry.description) }
}

function parseWorkspaceSlot(entry: Record<string, unknown>, diagnostics: ExtensionDiagnostic[]): WorkspaceSlotContribution {
  const id = text(entry.id, 'workspace slot id')
  if (/[\0\s]/u.test(id)) invalid('Extension workspace slot id cannot contain whitespace.')
  const slot = { id, name: text(entry.name, 'workspace slot name'), ...description(entry.description) }
  if (entry.sessionProfile === undefined) return slot
  const component = `workspaceSlots:${id}.sessionProfile`
  if (typeof entry.sessionProfile === 'string' && entry.sessionProfile.trim()) return { ...slot, sessionProfile: entry.sessionProfile.trim() }
  if (!isExtensionRecord(entry.sessionProfile)) {
    reportContributionError(diagnostics, component, new Error('Session profile must be an object.'), 'warning')
    return slot
  }
  return { ...slot, sessionProfile: parseSessionProfile(entry.sessionProfile, component, diagnostics) }
}

function parseSkill(entry: Record<string, unknown>): ExtensionSkillContribution {
  const slots = strings(entry.slots, 'skill slots'), tags = strings(entry.tags, 'skill tags')
  if (entry.defaultEnabled !== undefined && typeof entry.defaultEnabled !== 'boolean') invalid('Skill defaultEnabled must be boolean.')
  return { id: text(entry.id, 'skill id'), entry: manifestResourcePath(entry.entry), ...(slots ? { slots } : {}), ...(tags ? { tags } : {}),
    ...(entry.displayName === undefined ? {} : { displayName: text(entry.displayName, 'skill display name') }),
    ...(typeof entry.defaultEnabled === 'boolean' ? { defaultEnabled: entry.defaultEnabled } : {}) }
}

function parseExtensionI18n(value: unknown): ExtensionI18nCatalog | undefined {
  if (value === undefined) return undefined
  if (!isExtensionRecord(value)) invalid('Extension i18n must be an object.')
  const catalog: Record<string, Record<string, string>> = {}
  for (const [locale, rawTable] of Object.entries(value)) {
    if (!EXTENSION_LOCALE_TAG_RE.test(locale) || !isExtensionRecord(rawTable)) {
      invalid('Extension i18n locale entry is invalid.')
    }
    const messages: Record<string, string> = {}
    for (const [key, msg] of Object.entries(rawTable)) {
      if (!key.trim() || typeof msg !== 'string') {
        invalid('Extension i18n message must be a string.')
      }
      messages[key] = msg
    }
    if (Object.keys(messages).length > 0) {
      catalog[locale] = messages
    }
  }
  return Object.keys(catalog).length > 0 ? catalog : undefined
}

export function projectExtensionLocaleTable(
  component: string,
  raw: unknown,
  diagnostics: ExtensionDiagnostic[],
): Record<string, string> | undefined {
  if (!isExtensionRecord(raw)) {
    diagnostics.push({
      component,
      severity: 'warning',
      code: 'invalid_manifest',
      message: `${component} must be a JSON object of string messages.`,
    })
    return undefined
  }
  const messages: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim() || typeof value !== 'string') {
      diagnostics.push({
        component,
        severity: 'warning',
        code: 'ignored_metadata',
        message: `Ignored invalid i18n entry "${key || '(empty)'}".`,
      })
      continue
    }
    messages[key] = value
  }
  return Object.keys(messages).length > 0 ? messages : undefined
}

/** Recheck command and state targets after manifest parsing and again after app files are validated. */
export function surfaceContributionsForApps(
  source: Pick<ExtensionContributions, 'actions' | 'widgets'>,
  appIds: ReadonlySet<string>,
  diagnostics?: ExtensionDiagnostic[],
  hostChatAppIds?: ReadonlySet<string>,
) {
  const available = (key: string, command?: ExtensionCommand, stateAppId?: string) => {
    const appId = command?.type === 'open-app' || command?.type === 'open-popover' ? command.appId : undefined
    if (command?.type === 'open-popover' && hostChatAppIds?.has(command.appId)) {
      const message = 'Host-rendered chat apps cannot open in a popover.'
      if (!diagnostics) invalid(message)
      reportContributionError(diagnostics, key, new Error(message))
      return false
    }
    if ((!appId || appIds.has(appId)) && (!stateAppId || appIds.has(stateAppId))) return true
    const message = 'Extension command or widget state references an unavailable app in this bundle.'
    if (!diagnostics) invalid(message)
    reportContributionError(diagnostics, key, new Error(message))
    return false
  }
  return {
    actions: source.actions.filter(action => available(`actions:${action.id}`, action.command)).map(action => ({
      ...action, ...(action.quickActions ? { quickActions: action.quickActions.filter(item => available(`actions:${action.id}:quickActions:${item.id}`, item.command)) } : {}),
    })),
    ...(source.widgets ? { widgets: source.widgets.filter(widget => available(`widgets:${widget.id}`, widget.command, widget.stateBinding?.appId)).map(widget => ({
      ...widget, ...(widget.quickActions ? { quickActions: widget.quickActions.filter(item => available(`widgets:${widget.id}:quickActions:${item.id}`, item.command)) } : {}),
    })) } : {}),
  }
}

/** Keep invalid surface and protocol adapter entries local without rewriting retained metadata. */
export function parseStoredExtensionManifest(value: unknown, contributionDiagnostics: ExtensionDiagnostic[] = []) {
  return parseManifest(value, undefined, contributionDiagnostics)
}

function parseDocContribution(item: Record<string, unknown>): ExtensionDocContribution {
  const id = text(item.id, 'doc id')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(id)) {
    invalid('Extension doc id must be a safe identifier.')
  }
  const title = text(item.title, 'doc title')
  const docPath = manifestResourcePath(item.path)
  if (!docPath.toLowerCase().endsWith('.md')) {
    invalid('Extension documentation path must reference a .md file.')
  }
  let locales: Record<string, string> | undefined
  if (item.locales !== undefined) {
    if (!isExtensionRecord(item.locales)) invalid('Extension doc locales must be an object.')
    locales = {}
    for (const [localeKey, rawPath] of Object.entries(item.locales)) {
      const normalizedLocale = localeKey.trim()
      if (!normalizedLocale || normalizedLocale.length > 32) invalid('Invalid extension doc locale key.')
      const localePath = manifestResourcePath(rawPath)
      if (!localePath.toLowerCase().endsWith('.md')) {
        invalid(`Extension documentation locale path for ${normalizedLocale} must reference a .md file.`)
      }
      locales[normalizedLocale] = localePath
    }
  }
  return {
    id,
    title,
    path: docPath,
    ...(locales && Object.keys(locales).length > 0 ? { locales } : {}),
  }
}

export function parseExtensionManifest(value: unknown, diagnostics?: ExtensionDiagnostic[]): ExtensionManifestV1 {
  return parseManifest(value, diagnostics, diagnostics)
}

function parseManifest(value: unknown, diagnostics?: ExtensionDiagnostic[], contributionDiagnostics?: ExtensionDiagnostic[]): ExtensionManifestV1 {
  if (!isExtensionRecord(value)) invalid('Extension manifest must be an object.')
  if (value.schemaVersion !== 1) {
    throw new ExtensionOperationError('unsupported_manifest_version', 'This HBS version supports extension manifest schemaVersion 1. The source bundle was not changed.')
  }
  const contributes = value.contributes ?? {}
  if (!isExtensionRecord(contributes)) invalid('Extension contributes must be an object.')
  const supported = new Set(['actions', 'surfaceSlots', 'surfaceViews', 'assistantExtensions', 'consumesCapabilities', 'capabilityProviders', 'backgroundTasks', 'inferenceEngines', 'modalityProviders', 'slashCommands', 'agents', 'hooks', 'widgets', 'providerAdapters', 'settingsPage', 'settings', 'apps', 'themes', 'styles', 'shellLayout', 'skills', 'skillSlots', 'agentSurfaces', 'capabilityManagement', 'workspaceSlots', 'sessionProfiles', 'promptModules', 'regexRulePacks', 'docs', 'hostRuntime', 'controls', 'tools', 'controlOverlays', 'languagePacks'])
  if (Object.keys(contributes).some((key) => !supported.has(key))) {
    throw new ExtensionOperationError('unsupported_contribution', 'This bundle requests a contribution category that this HBS version does not support.')
  }
  if (contributes.settingsPage !== undefined && contributes.settingsPage !== 'assistantHubV1') invalid('Unknown Host settings page.')
  const actions = entries(contributes.actions, 'actions', parseAction, contributionDiagnostics)
  const widgets = contributes.widgets === undefined ? undefined : entries(contributes.widgets, 'widgets', parseWidget, contributionDiagnostics)
  const settings = entries(publicSettingEntries(contributes.settings, diagnostics), 'settings', parseSetting)
  const booleanSettingIds = new Set(settings.filter((setting) => setting.type === 'boolean').map((setting) => setting.id))
  const styles = contributes.styles === undefined ? undefined : entries(contributes.styles, 'styles', parseStyle)
  if (styles?.some((style) => style.enabledBySetting !== undefined && !booleanSettingIds.has(style.enabledBySetting))) {
    invalid('Extension style enabledBySetting must reference a boolean setting declared in this bundle.')
  }
  const shellLayout = contributes.shellLayout === undefined ? undefined : parseShellLayout(contributes.shellLayout)
  const runtime = contributes.hostRuntime
  if (runtime !== undefined && (!isExtensionRecord(runtime) || runtime.api !== 'hbs.browser-control.v1' || Object.keys(runtime).some((key) => !['api', 'entry', 'tool', 'mcp'].includes(key)))) invalid('Unsupported Host runtime integration.')
  const hostRuntime = isExtensionRecord(runtime) ? { api: 'hbs.browser-control.v1' as const, entry: manifestResourcePath(runtime.entry), tool: manifestResourcePath(runtime.tool), mcp: manifestResourcePath(runtime.mcp) } : undefined
  const apps = entries(contributes.apps, 'apps', parseApp, contributionDiagnostics, 'error', entry => entry.closeHandshake !== undefined
    || Array.isArray(entry.requirements) && entry.requirements.some(req => isExtensionRecord(req) && (req.capability === 'modalityV1' || req.capability === 'predictionV1' || req.capability === 'modelPickerV1' || req.capability === 'commandPickerV1')))
  const appIds = new Set(apps.map((app) => app.id))
  const hostChatAppIds = new Set(apps.filter((app) => app.hostSurface === 'chat').map((app) => app.id))
  const icon = value.icon === undefined ? undefined : parseExtensionIconPath(value.icon)
  const iconDark = value.iconDark === undefined ? undefined : parseExtensionIconPath(value.iconDark)
  const i18n = parseExtensionI18n(value.i18n)
  const minHostVersion = value.minHostVersion === undefined ? undefined : parseExtensionMinHostVersion(value.minHostVersion)
  if (value.breaking !== undefined && typeof value.breaking !== 'boolean') {
    invalid('Extension breaking flag must be a boolean.')
  }
  const breaking = value.breaking === true ? true : undefined
  return {
    schemaVersion: 1,
    id: text(value.id, 'id'),
    name: text(value.name, 'name'),
    version: typeof value.version === 'string' ? value.version : text(value.version, 'version'),
    ...(minHostVersion ? { minHostVersion } : {}),
    ...(breaking ? { breaking } : {}),
    ...description(value.description),
    ...(icon ? { icon } : {}),
    ...(iconDark ? { iconDark } : {}),
    ...(i18n ? { i18n } : {}),
    contributes: {
      ...(contributes.settingsPage === 'assistantHubV1' ? { settingsPage: contributes.settingsPage } : {}),
      ...agentManagement(contributes, apps, contributionDiagnostics),
      ...parseSurfaces(contributes, contributionDiagnostics),
      ...parseAssistantExtensions(contributes.assistantExtensions, appIds, contributionDiagnostics ?? []),
      ...(hostRuntime ? { hostRuntime } : {}),
      ...surfaceContributionsForApps({ actions, widgets }, appIds, contributionDiagnostics, hostChatAppIds),
      ...(contributes.slashCommands === undefined ? {} : { slashCommands: entries(contributes.slashCommands, 'slashCommands', item => parseSlashCommand(item, appIds, hostChatAppIds), diagnostics) }),
      ...(contributes.agents === undefined ? {} : { agents: entries(contributes.agents, 'agents', parseAgent, diagnostics) }),
      ...(contributes.capabilityProviders === undefined ? {} : { capabilityProviders: entries(contributes.capabilityProviders, 'capabilityProviders', parseCapabilityProvider, contributionDiagnostics) }),
      ...(contributes.consumesCapabilities === undefined ? {} : { consumesCapabilities: entries(contributes.consumesCapabilities, 'consumesCapabilities', parseCapabilityRequirement, contributionDiagnostics) }),
      ...(contributes.backgroundTasks === undefined ? {} : { backgroundTasks: entries(contributes.backgroundTasks, 'backgroundTasks', backgroundTaskParser(), contributionDiagnostics) }),
      ...(contributes.inferenceEngines === undefined ? {} : { inferenceEngines: entries(contributes.inferenceEngines, 'inferenceEngines', parseInferenceEngine) }),
      ...(contributes.modalityProviders === undefined ? {} : { modalityProviders: entries(contributes.modalityProviders, 'modalityProviders', parseModalityProvider, contributionDiagnostics) }),
      ...(contributes.providerAdapters === undefined ? {} : { providerAdapters: entries(contributes.providerAdapters, 'providerAdapters', parseProviderAdapter, contributionDiagnostics) }),
      ...(contributes.hooks === undefined ? {} : { hooks: entries(contributes.hooks, 'hooks', parseExtensionHook, contributionDiagnostics) }),
      settings,
      apps,
      themes: entries(contributes.themes, 'themes', parseTheme),
      ...(styles ? { styles } : {}),
      ...(shellLayout ? { shellLayout } : {}),
      skills: entries(contributes.skills, 'skills', parseSkill),
      skillSlots: entries(contributes.skillSlots, 'skillSlots', parseSkillSlot),
      ...(contributes.sessionProfiles === undefined ? {} : { sessionProfiles: entries(contributes.sessionProfiles, 'sessionProfiles', item => parseNamedSessionProfile(item, contributionDiagnostics ?? []), contributionDiagnostics ?? [], 'warning') }),
      ...regexContributions(contributes.regexRulePacks, contributionDiagnostics ?? diagnostics ?? []),
      ...(contributes.promptModules === undefined ? {} : { promptModules: entries(contributes.promptModules, 'promptModules', parsePromptModule, contributionDiagnostics ?? [], 'warning') }),
      ...(contributes.workspaceSlots === undefined ? {} : { workspaceSlots: entries(contributes.workspaceSlots, 'workspaceSlots', item => parseWorkspaceSlot(item, contributionDiagnostics ?? []), contributionDiagnostics, 'error',
        item => {
          const profile = item.sessionProfile
          return isExtensionRecord(profile) && ['envelopeMode', 'skills', 'builtinTools', 'inheritUserPreset'].some(key => Object.hasOwn(profile, key))
        }) }),
      ...(contributes.docs === undefined ? {} : { docs: entries(contributes.docs, 'docs', parseDocContribution) }),
      ...(contributes.controls === undefined ? {} : { controls: entries(contributes.controls, 'controls', parseControl) }),
      ...(contributes.tools === undefined ? {} : { tools: entries(contributes.tools, 'tools', parseExtensionToolContribution) }),
      ...(contributes.controlOverlays === undefined ? {} : { controlOverlays: entries(contributes.controlOverlays, 'controlOverlays', parseControlOverlay) }),
      ...(contributes.languagePacks === undefined ? {} : { languagePacks: entries(contributes.languagePacks, 'languagePacks', parseLanguagePack) }),
    },
  }
}

/** New namespace projection isolates independent contributions; legacy parsing stays strict. */
export function projectExtensionContributions(value: unknown, diagnostics: ExtensionDiagnostic[]): ExtensionContributions {
  const empty = { actions: [], apps: [], settings: [], themes: [] }
  if (!isExtensionRecord(value) || value.schemaVersion !== 1 || !isExtensionRecord(value.contributes ?? {})) {
    diagnostics.push({ component: 'hbs', severity: 'error', code: 'unsupported_contribution', message: 'Invalid or unsupported com.hongbaoshu namespace.' })
    return empty
  }
  const source = value.contributes as Record<string, unknown> | undefined ?? {}
  const report = (component: string, error: unknown) => reportContributionError(diagnostics, component, error)
  const read = <T extends { id: string }>(key: string, parse: (item: Record<string, unknown>) => T) =>
    entries(source[key], key, parse, diagnostics)
  const apps = read('apps', parseApp), appIds = new Set(apps.map(app => app.id))
  const hostChatAppIds = new Set(apps.filter(app => app.hostSurface === 'chat').map(app => app.id))
  const actions = read('actions', parseAction)
  const widgets = source.widgets === undefined ? undefined : read('widgets', parseWidget)
  const settings = entries(publicSettingEntries(source.settings, diagnostics), 'settings', parseSetting, diagnostics)
  const booleanSettingIds = new Set(settings.filter((setting) => setting.type === 'boolean').map((setting) => setting.id))
  const styles = source.styles === undefined
    ? undefined
    : read('styles', parseStyle).filter((style) => {
        if (style.enabledBySetting !== undefined && !booleanSettingIds.has(style.enabledBySetting)) {
          report(`styles:${style.id}`, new Error('The referenced boolean setting is unavailable.'))
          return false
        }
        return true
      })
  let shellLayout: ExtensionShellLayoutContribution | undefined
  if (source.shellLayout !== undefined) {
    try {
      shellLayout = parseShellLayout(source.shellLayout)
    } catch (error) {
      report('shellLayout', error)
    }
  }
  const result: ExtensionContributions = { apps, ...(source.settingsPage === 'assistantHubV1' ? { settingsPage: source.settingsPage } : {}), ...agentManagement(source, apps, diagnostics), ...parseSurfaces(source, diagnostics), ...parseAssistantExtensions(source.assistantExtensions, appIds, diagnostics), ...surfaceContributionsForApps({ actions, widgets }, appIds, diagnostics, hostChatAppIds), settings, themes: read('themes', parseTheme),
    ...(source.slashCommands === undefined ? {} : { slashCommands: read('slashCommands', item => parseSlashCommand(item, appIds, hostChatAppIds)) }),
    ...(source.agents === undefined ? {} : { agents: read('agents', parseAgent) }),
    ...(source.capabilityProviders === undefined ? {} : { capabilityProviders: read('capabilityProviders', parseCapabilityProvider) }),
    ...(source.consumesCapabilities === undefined ? {} : { consumesCapabilities: read('consumesCapabilities', parseCapabilityRequirement) }),
    ...(source.backgroundTasks === undefined ? {} : { backgroundTasks: read('backgroundTasks', backgroundTaskParser()) }),
    ...(source.inferenceEngines === undefined ? {} : { inferenceEngines: read('inferenceEngines', parseInferenceEngine) }),
    ...(source.modalityProviders === undefined ? {} : { modalityProviders: read('modalityProviders', parseModalityProvider) }),
    ...(source.providerAdapters === undefined ? {} : { providerAdapters: read('providerAdapters', parseProviderAdapter) }),
    ...(source.hooks === undefined ? {} : { hooks: read('hooks', parseExtensionHook) }),
    ...(styles ? { styles } : {}), ...(shellLayout ? { shellLayout } : {}),
    skillSlots: read('skillSlots', parseSkillSlot),
    ...(source.sessionProfiles === undefined ? {} : { sessionProfiles: entries(source.sessionProfiles, 'sessionProfiles', item => parseNamedSessionProfile(item, diagnostics), diagnostics, 'warning') }),
    ...regexContributions(source.regexRulePacks, diagnostics),
    ...(source.promptModules === undefined ? {} : { promptModules: entries(source.promptModules, 'promptModules', parsePromptModule, diagnostics, 'warning') }),
    ...(source.workspaceSlots === undefined ? {} : { workspaceSlots: read('workspaceSlots', item => parseWorkspaceSlot(item, diagnostics)) }),
    ...(source.docs === undefined ? {} : { docs: read('docs', parseDocContribution) }),
    controls: read('controls', parseControl), skills: read('skills', parseSkill), tools: read('tools', parseExtensionToolContribution),
    ...(source.controlOverlays === undefined ? {} : { controlOverlays: read('controlOverlays', parseControlOverlay) }),
    ...(source.languagePacks === undefined ? {} : { languagePacks: read('languagePacks', parseLanguagePack) }) }
  if (source.settingsPage !== undefined && source.settingsPage !== 'assistantHubV1') report('settingsPage', new Error('Unknown Host settings page.'))
  if (source.hostRuntime !== undefined) {
    report('hostRuntime', new ExtensionOperationError('unsupported_contribution', 'Package code cannot run in Main. Use a supported Host tool contribution and standard MCP declaration.'))
  }
  for (const key of Object.keys(source)) if (!['apps', 'actions', 'surfaceSlots', 'surfaceViews', 'assistantExtensions', 'consumesCapabilities', 'capabilityProviders', 'backgroundTasks', 'inferenceEngines', 'modalityProviders', 'slashCommands', 'agents', 'hooks', 'widgets', 'providerAdapters', 'settingsPage', 'settings', 'themes', 'styles', 'shellLayout', 'skills', 'skillSlots', 'agentSurfaces', 'capabilityManagement', 'workspaceSlots', 'sessionProfiles', 'promptModules', 'regexRulePacks', 'docs', 'skillPresentation', 'controls', 'hostRuntime', 'tools', 'controlOverlays', 'languagePacks'].includes(key)) {
    report(key, new Error(`Unsupported contribution: ${key}.`))
  }
  return result
}

export function acceptsExtensionSetting(setting: ExtensionSettingContribution, value: unknown): boolean {
  if (setting.type === 'choice') return typeof value === 'string' && setting.options.some((option) => option.value === value)
  if (setting.type === 'number') return typeof value === 'number' && Number.isFinite(value)
  return typeof value === setting.type
}
