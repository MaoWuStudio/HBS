// SPDX-License-Identifier: MPL-2.0
import { marketplaceModeration } from './marketplace-moderation'
import type { HbsWorkspaceSessionProfile } from '@hongbaoshu/frontend-api/plugin'
import { parsePluginPackageOrigin, type PluginPackageOrigin } from '@shared/contracts/pluginManagement'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, promises as fs, readSync } from 'node:fs'
import path from 'node:path'
import { CHAT_USER_TURN_FILE_MAX_BYTES } from '@shared/chat/chatUserTurnAttachmentLimits'
import { inferPreviewMimeTypeFromPath, parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import { issueWorkbenchMediaPreviewUrl, openIssuedWorkbenchMediaPreview } from '../workspace/media/workbench-media-preview-registry'
import {
  assertInstallationIdentityAvailable,
  ExtensionInstallationStore,
  hasUnknownInstallationData,
  INSTALLATION_ID,
  quarantinedInstallationCount,
  readUninstallChoices,
  recordUninstallChoice,
  recoveryOwnerUnverified,
  type InstallationRegistry,
  type StoredInstallation,
} from './extension-installation-store'
import { ExtensionFileLeases } from './extension-file-leases'
import { executionDigest, installationLineage } from './extension-task-identity'
import { PluginUiResources } from './plugin-ui-resources'
import { createRangeAwareBytesResponse, createRangeAwareFileResponse } from './extension-file-response'
import type { WorkspaceAssetLease } from './extension-workspace-files'
import { isDeepStrictEqual } from 'node:util'
import type { AssetInventoryEntry, AssetInventoryError, SkillAsset, McpServerAsset } from '@shared/assets/assetContracts'
import { ECOSYSTEM_PLUGIN_MANIFEST_PATHS, readExtensionPackage, readPortableSkill } from './extension-package'
import { interpolateMarkdown, readAgentMarkdownBody, resolveSlashCommandTemplates } from './extension-markdown-components'
import { findPromptHookSourceFiles, hookCommandDigest } from './extension-hook-contributions'
import { collectPackagePromptModules, pluginPromptModuleId, validatePackagePromptModules, type PluginPromptInventory, type SelectPluginPrompt } from './extension-prompt-modules'
import type { WorkspaceSlotSelection } from '@shared/workspace/workspaceCollections'
import { readEngine } from '../providers/local/engine-manifest'
import { isManagedAuthoringPluginSourcePath } from './plugin-authoring-directory'
import { deriveFallbackPluginNameFromSource } from './plugin-package-source'
import { hasUnrecoveredPackageUpdate, recoverExtensionPackageUpdate, recoverExtensionPackageUpdates, switchExtensionPackage, type PackageRecoveryIssue } from './extension-package-update'
import { materializePluginMcp, parsePluginMcp, pluginMcpId, readPackageMcpDeclarations, verifyAndReadStoredPackageMcpSync, type PluginMcpDeclaration } from './extension-mcp'
import { skillSlotsOf } from '@shared/assets/skillCatalog'
import { BUILTIN_WORKSPACE_SLOTS } from '@shared/workspace/workspaceCollections'
import { parseAssetDocumentResourceHref } from '@shared/assets/assetDocumentResources'
import { parseSkillPackageOrigin, skillResourcePath, type SkillPackageOrigin } from '@shared/contracts/skillManagement'
import type { ContextPolicyTargetInput, ContextPolicySnapshot } from '@shared/chat/conversationContextPolicy'
import type { HbsDocumentsBinding } from '@hongbaoshu/frontend-api/experimental'
import { parseExtensionToolDefinition } from './extension-tool-contributions'
import type { ExtensionToolContribution } from '@shared/extensions/extensionContracts'
import { directSkillAssetFromMarkdown } from '../workspace/assets/asset-scanner'
import type { ExtensionWorkbenchScope } from './extension-workbench-domain'
import { formatHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'
import type { ManualArticle } from '@shared/links/appResources'
import {
  EXTENSION_RESOURCE_SCHEME,
  type ExtensionAppDocument,
  type ExtensionAppContribution,
  type ExtensionDocContribution,
  type ExtensionSlashCommandContribution,
  type ExtensionAppState,
  type ExtensionHookContribution,
  type ExtensionHookTrustRequest,
  type ExtensionJsonValue,
  type ExtensionLocalChangeResolution,
  type ExtensionManifestV1,
  type ExtensionSettingValue,
  type ExtensionShellCustomizationState,
  type ExtensionLoadedLanguagePack,
  type ExtensionUpdatePolicy,
  type ExtensionsSnapshot,
  type InstalledExtension,
  type ExtensionDiagnostic,
  type ExtensionWorkbenchContext,
  type ExtensionWorkbenchCapability,
  type ExtensionAppCapabilities,
} from '@shared/extensions/extensionContracts'
import {
  acceptsExtensionSetting,
  compareExtensionSemver,
  ExtensionOperationError,
  extensionRelativePath,
  isExtensionRecord,
  parseStoredExtensionManifest as parseExtensionManifest,
  surfaceContributionsForApps,
} from './extension-manifest'
import {
  copyExtensionBundle,
  inspectExtensionBundle,
  hasExtensionData,
  ensureExtensionDirectory,
  isInsideExtensionDirectory,
  isMissingExtensionFile,
  openExtensionFile,
  readExtensionJson,
  readExtensionJsonSync,
  requireExtensionStorageDocument,
  readExtensionText,
  readExtensionTextSync,
  removeExtensionPackageDirectory,
  renameExtensionPath,
  requireExtensionDirectory,
  sameExtensionPath,
  writeExtensionJson,
} from './extension-files'
import {
  inspectExtensionCapabilityResources,
  isProtectedExtensionResource,
  isPublicExtensionAppResource,
  type ExtensionProtectedResources,
} from './extension-resource-policy'
import { sanitizeExtensionCss } from '@shared/extensions/extensionCustomization'
import { callPluginService, decodePluginMedia, mediaMime, openPluginMedia, safeMediaName, writePluginMedia } from './extension-plugin-service-bridge'
import { stickerMime } from '../assets/sticker-mime'
import { resolveSessionCapabilityPolicy } from '../harness/agents/workspace-session-profile'
import { secretaryExtensionRequest, secretaryStore } from '../secretary/secretary-runtime'
import { requestExtensionAgentTurn, retireStaleActorTurns } from './extension-agent-runtime'
import { applyHostMcpServerOverride } from '../tools/mcp/mcp-authentication-config'

export interface ExtensionRuntimeHook {
  readonly extensionId: string
  readonly packageId: string
  readonly packageRoot: string
  readonly generation: number | undefined
  readonly hook: ExtensionHookContribution
  readonly promptTemplate?: string
  promptSourceFiles?(): readonly string[]
  isCurrent(): boolean
  commandEnvironment?(): Promise<Readonly<Record<string, string>>>
}

function commandHookGrant(record: StoredInstallation, hookId: string, commandDigest: string): string | undefined {
  if ((record.surfaceProjectionVersion ?? 0) < 4) return undefined
  const grants = record.trustedCommandHooks
  if (!isExtensionRecord(grants) || !Object.hasOwn(grants, hookId)) return undefined
  const grant = grants[hookId]
  return isExtensionRecord(grant) && grant.commandDigest === commandDigest && grant.packageDigest === record.contentDigest
    && typeof grant.grantId === 'string' && INSTALLATION_ID.test(grant.grantId) ? grant.grantId : undefined
}

export interface ExtensionHostRuntimeChange {
  readonly revision: number
  readonly runtimes: readonly Readonly<{
    id: string
    packageId: string
    enabled: boolean
    version: string
    tools: readonly ExtensionToolContribution[]
  }>[]
}

type AdvancedCapability = 'commandPickerV1' | 'modelPickerV1' | 'businessCapabilitiesV1' | 'backgroundTasksV1' | 'connectionsV1' | 'actionProposalsV1' | 'automationsV1' | 'fileLeasesV1' | 'predictionV1' | 'modalityV1' | 'workspaceSlotsV1' | 'pluginServiceV1' | 'surfaceSlotsV1' | 'agentRuntimeV1' | 'viewportSnapshotV1' | 'mediaPreviewV1'
interface ResourceGrant {
  fileLeases?: ExtensionFileLeases
  readonly instanceKey?: string
  modality?: import('./extension-modality-bridge').ExtensionModalityBridge
  watchingSlotAssets?: boolean
  readonly slotAssets?: Map<string, WorkspaceAssetLease>
  readonly snapshotFiles?: Set<string>
  readonly initialContext?: Record<string, ExtensionJsonValue>
  readonly parentKey?: string
  readonly media?: boolean
  readonly extensionId: string
  readonly packageRoot: string
  readonly app: ExtensionAppContribution
  readonly protectedResources: ExtensionProtectedResources
}
interface IconGrant {
  readonly extensionId: string
  readonly packageRoot: string
  readonly iconPaths: readonly string[]
}
export interface ExtensionDocumentsBinding extends HbsDocumentsBinding { readonly holder: string }
export interface ExtensionDocumentSettlement {
  commit(): void | Promise<void>
  cancel(): void | Promise<void>
}

interface ActiveAppDocument {
  deliveredMedia?: Map<string, import('@shared/chat/chatStoredFile').ChatStoredFile>
  bundledSecretary?: boolean
  extensionId: string
  appId: string
  body: string
  policy: string
  popoverSafeModeShortcut?: string
  contextPolicy?: ContextPolicyTargetInput
  contextAccess?: 'read' | 'read-write'
  documents?: ExtensionDocumentsBinding
  workbench?: ExtensionWorkbenchContext
  assertWorkbenchCurrent?: () => void
  capabilities?: ExtensionAppCapabilities
  commandPicker?: import('./extension-command-picker').ExtensionCommandPicker
  modelPicker?: import('./extension-model-picker').ExtensionModelPicker
  predictions?: Map<string, AbortController>
  abort: AbortController
  ownerPage?: AbortSignal
  closeHandshake?: boolean
  checkpointOpen?: boolean
  closing?: boolean
  // A failed close belongs only to this live document, never to a later view.
  preparation?: Promise<ExtensionDocumentSettlement>
  closeOperation?: Promise<void>
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.glb': 'model/gltf-binary', '.mp4': 'video/mp4', '.webm': 'video/webm', '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
}

function mediaHeaders(mime: string) {
  return { 'content-type': mime, 'cache-control': 'no-store', 'access-control-allow-origin': '*',
    'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff' }
}

function jsonObject(value: unknown): value is Record<string, ExtensionJsonValue> {
  if (!isExtensionRecord(value)) return false
  const ancestors = new Set<object>()
  const visit = (item: unknown): boolean => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return true
    if (typeof item === 'number') return Number.isFinite(item)
    if (!item || typeof item !== 'object' || ancestors.has(item)) return false
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return false
    if (Object.getOwnPropertySymbols(item).length > 0) return false
    ancestors.add(item)
    const valid = Array.isArray(item) ? Array.from(item).every(visit) : Object.values(item).every(visit)
    ancestors.delete(item)
    return valid
  }
  try {
    return visit(value) && typeof JSON.stringify(value) === 'string'
  } catch {
    return false
  }
}

function isLocalDevPluginRecord(record: StoredInstallation): boolean {
  return !record.bundledPackageId
    && !record.skillOrigin
    && (record.pluginOrigin?.source.kind === 'local' || (!record.pluginOrigin && Boolean(record.sourceDirectory)))
}

function sameInstallationIdentity(left: StoredInstallation | undefined, right: StoredInstallation | undefined): boolean {
  if (!left || !right) return left === right
  return left.id === right.id
    && left.installed === right.installed
    && left.enabled === right.enabled
    && left.generation === right.generation
    && left.contentDigest === right.contentDigest
}

function availableSlashCommands(commands: readonly ExtensionSlashCommandContribution[], apps: readonly ExtensionAppContribution[], diagnostics: ExtensionDiagnostic[]) {
  return commands.filter(command => {
    const action = command.action
    if (action.type !== 'open-app') return true
    const targetApp = apps.find(app => app.id === action.appId)
    if (!targetApp) {
      diagnostics.push({ component: `slashCommands:${command.id}`, severity: 'error', code: 'invalid_manifest', message: 'The target app is unavailable in this bundle.' })
      return false
    }
    if (action.presentation === 'popover' && targetApp.hostSurface === 'chat') {
      diagnostics.push({ component: `slashCommands:${command.id}`, severity: 'error', code: 'invalid_manifest', message: 'Host-rendered chat apps cannot open in a popover.' })
      return false
    }
    return true
  })
}

interface StoredMcp {
  declarations: Record<string, PluginMcpDeclaration>
  sourceHash: string
  sourceFiles?: string[]
}
function readStoredMcp(value: unknown): { mcp?: StoredMcp; unreadable: boolean } {
  if (value === undefined) return { unreadable: false }
  if (!isExtensionRecord(value) || typeof value.sourceHash !== 'string' || !isExtensionRecord(value.declarations)) return { unreadable: true }
  if (value.sourceFiles !== undefined && (!Array.isArray(value.sourceFiles) || value.sourceFiles.some(item => typeof item !== 'string' || !item))) {
    return { unreadable: true }
  }
  const diagnostics: ExtensionDiagnostic[] = []
  const declarations = parsePluginMcp({ mcpServers: value.declarations }, diagnostics)
  return {
    mcp: {
      declarations,
      sourceHash: value.sourceHash,
      ...(Array.isArray(value.sourceFiles) ? { sourceFiles: value.sourceFiles as string[] } : {}),
    },
    unreadable: diagnostics.length > 0,
  }
}

const MCP_STORAGE_DIAGNOSTIC: ExtensionDiagnostic = {
  component: 'mcp', severity: 'error', code: 'mcp_storage_unreadable',
  message: 'Some stored MCP declarations are unreadable. Their data has been retained.',
}

function escapeAttribute(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;').replace(/</gu, '&lt;')
}

function appContentSecurityPolicy(token: string, secretaryMedia = false, nestedFrames = false): string {
  const source = `${EXTENSION_RESOURCE_SCHEME}://${token}`
  return [
    "default-src 'none'",
    `script-src ${source} 'unsafe-inline' 'wasm-unsafe-eval'`,
    `worker-src ${source} blob:`,
    `style-src ${source} 'unsafe-inline'`,
    `img-src ${source} data: blob:${secretaryMedia ? ' hbs-media:' : ''}`,
    `font-src ${source} data:`,
    `media-src ${source} data: blob:${secretaryMedia ? ' hbs-media:' : ''}`,
    `connect-src ${source}`,
    `base-uri ${source}`,
    "form-action 'none'",
    "object-src 'none'",
    nestedFrames ? `frame-src ${EXTENSION_RESOURCE_SCHEME}:` : "frame-src 'none'",
  ].join('; ')
}

/** Host owns installation, settings and app data independently of any visible iframe. */
export class ExtensionManager {
  private pluginUi?: PluginUiResources
  private bundledSecretaryAvailable = true

  // A profile can outlive the build that installed Secretary. Keep the registry
  // and user choices intact so a later build can restore the same installation.
  setBundledSecretaryAvailable(available: boolean) {
    this.bundledSecretaryAvailable = available
  }

  private withheldBundle(record: StoredInstallation): boolean {
    return !this.bundledSecretaryAvailable && record.bundledPackageId === 'hbs.secretary'
  }

  setPluginUiRoot(root: string) {
    this.pluginUi = new PluginUiResources(root)
  }

  private readonly installationListeners = new Set<() => void>()
  private notifyInstallationsChanged() {
    for (const listener of this.installationListeners) {
      try { listener() } catch (error) { console.error('[Extensions] Installation observer failed:', error) }
    }
  }
  onInstallationsChanged(listener: () => void): () => void { this.installationListeners.add(listener); return () => this.installationListeners.delete(listener) }
  private readonly backgroundListeners = new Set<() => void>()
  onBackgroundChanged(listener: () => void) { this.backgroundListeners.add(listener); return () => this.backgroundListeners.delete(listener) }
  notifyBackgroundChanged() { for (const listener of this.backgroundListeners) listener() }
  private readonly settingsListeners = new Set<(extensionId: string) => void>()
  onSettingsChanged(listener: (extensionId: string) => void): () => void { this.settingsListeners.add(listener); return () => this.settingsListeners.delete(listener) }
  private readonly mcpListeners = new Set<(serverIds: readonly string[]) => void | Promise<void>>()
  private readonly pendingMcpChanges = new Set<string>()
  onMcpComponentsChanged(listener: (serverIds: readonly string[]) => void | Promise<void>): () => void { this.mcpListeners.add(listener); return () => this.mcpListeners.delete(listener) }
  private readonly mcpRemovedListeners = new Set<(serverIds: readonly string[]) => void>()
  onMcpServersRemoved(listener: (serverIds: readonly string[]) => void): () => void { this.mcpRemovedListeners.add(listener); return () => this.mcpRemovedListeners.delete(listener) }
  private readonly changeListeners = new Set<(change: ExtensionHostRuntimeChange) => void | Promise<void>>()
  onHostRuntimesChanged(listener: (change: ExtensionHostRuntimeChange) => void | Promise<void>): () => void { this.changeListeners.add(listener); return () => this.changeListeners.delete(listener) }
  private readonly root: string
  private readonly registry: ExtensionInstallationStore
  private readonly packagesRoot: string
  private tail: Promise<unknown> = Promise.resolve()
  private recoveryReady = false
  private packageRecoveryIssues = new Map<string, PackageRecoveryIssue>()
  private mutationTail: Promise<unknown> = Promise.resolve()
  private runtimeRevision = 0
  private pendingRuntimeChange?: ExtensionHostRuntimeChange
  private readonly agentLifetimes = new Map<string, AbortController>()
  private readonly resourceGrants = new Map<string, ResourceGrant>()
  private readonly appTokens = new Map<string, string>()
  private readonly iconGrants = new Map<string, IconGrant>()
  private readonly iconTokens = new Map<string, string>()
  private readonly appDocuments = new Map<string, ActiveAppDocument>()
  private readonly closingLiveCalls = new Map<Promise<void>, AbortSignal>()
  private readonly appDocumentKeys = new Map<string, string>()
  private readonly closingExtensions = new Set<string>()
  private settleDocument?: (documentUrl: string, binding: ExtensionDocumentsBinding, options?: { forceOnFailure?: boolean }) => Promise<void | ExtensionDocumentSettlement>
  private settleGenericDocument?: (url: string, options?: { forceOnFailure?: boolean }) => Promise<void | ExtensionDocumentSettlement>
  setAppDocumentSettler(settle: (documentUrl: string, binding: ExtensionDocumentsBinding, options?: { forceOnFailure?: boolean }) => Promise<void | ExtensionDocumentSettlement>, generic?: typeof this.settleGenericDocument): void {
    this.settleDocument = settle
    this.settleGenericDocument = generic
  }

  async settleAppDocument(documentUrl: string): Promise<void> {
    const url = new URL(documentUrl)
    const document = this.appDocuments.get(url.hostname + url.pathname)
    if (!document) return
    document.closeOperation ??= this.prepareAppDocument(document, documentUrl).then(async prepared => {
      try {
        await prepared?.commit()
      } catch (error) {
        await prepared?.cancel()
        throw error
      }
    }).finally(() => { document.closeOperation = undefined })
    return document.closeOperation
  }

  private async prepareAppDocument(
    document: ActiveAppDocument,
    documentUrl: string,
    options?: { forceOnFailure?: boolean },
  ): Promise<ExtensionDocumentSettlement | undefined> {
    if (document.preparation) return document.preparation
    if (document.closing || !document.documents && !document.closeHandshake) return
    const binding = document.documents
    const settle = binding ? this.settleDocument?.bind(this, documentUrl, binding, options) : this.settleGenericDocument?.bind(this, documentUrl, options)
    if (!settle) {
      if (options?.forceOnFailure) return
      throw new ExtensionOperationError('unavailable', 'Document close coordination is unavailable.')
    }
    document.closing = true
    document.checkpointOpen = !binding && document.closeHandshake
    const reopen = () => {
      document.closing = false
      document.preparation = undefined
    }
    // Register the preparation before invoking the settler, including when it throws synchronously.
    document.preparation = Promise.resolve().then(settle).finally(() => { document.checkpointOpen = false }).then(receipt => {
      // A single-view close can share this checkpoint with a package-wide update.
      // Both callers must observe one commit, including while it is still in flight.
      let committed: Promise<void> | undefined, cancelled: Promise<void> | undefined
      const cancel = () => {
        cancelled ??= Promise.resolve().then(() => receipt?.cancel()).finally(reopen)
        return cancelled
      }
      return {
        commit: () => {
          if (committed) return committed
          if (cancelled) return cancelled.then(() => { throw new ExtensionOperationError('unavailable', 'This document checkpoint was cancelled.') })
          committed = Promise.resolve().then(() => receipt?.commit()).then(() => { document.preparation = undefined })
          return committed
        },
        // A completed close cannot be undone by another caller cancelling its batch.
        cancel: () => committed ? committed.then(() => undefined, cancel) : cancel(),
      }
    }).catch(error => {
      reopen()
      throw error
    })
    return document.preparation
  }

  private async settleExtensionDocuments(extensionId: string, options?: { forceOnFailure?: boolean }): Promise<void> {
    this.closingExtensions.add(extensionId)
    const prepared: ExtensionDocumentSettlement[] = []
    try {
      for (const [key, document] of [...this.appDocuments]) if (document.extensionId === extensionId) {
        const url = `${EXTENSION_RESOURCE_SCHEME}://${key}`
        try {
          if (this.appDocuments.get(key) !== document) continue
          const receipt = await this.prepareAppDocument(document, url, options)
          if (receipt) prepared.push(receipt)
        } catch (error) {
          if (!options?.forceOnFailure) throw error
          // Force teardown on disable/uninstall so a frozen or malicious iframe
          // cannot permanently block disabling or uninstalling the extension.
          this.retireAppDocument(key)
        }
      }
      for (const receipt of prepared) {
        try {
          await receipt.commit()
        } catch (error) {
          if (!options?.forceOnFailure) throw error
        }
      }
    } catch (error) {
      // Checkpointing may save accepted edits, but its authority remains live until every
      // view has prepared. A refusal preserves every iframe, including unaccepted input.
      await Promise.allSettled(prepared.map(receipt => receipt.cancel()))
      this.closingExtensions.delete(extensionId)
      throw error
    }
  }
  async retireAppDocuments(ownerPage?: AbortSignal): Promise<void> {
    const failures: unknown[] = []
    const retiring = new Set<AbortSignal>()
    const documents = [...this.appDocuments].filter(([, doc]) => !ownerPage || doc.ownerPage === ownerPage)
    for (const [key, document] of documents) {
      retiring.add(document.abort.signal)
      this.resourceGrants.get(key.split('/')[0]!)?.modality?.abortLiveCalls()
    }
    for (const [key, document] of documents) {
      const url = `${EXTENSION_RESOURCE_SCHEME}://${key}`
      try { await this.settleAppDocument(url) } catch (error) { failures.push(error) }
      finally { this.closeAppDocument(document.extensionId, document.appId, url) }
    }
    await Promise.allSettled([...this.closingLiveCalls].filter(([, owner]) => retiring.has(owner)).map(([task]) => task))
    if (failures.length) throw new AggregateError(failures, 'Some closed app documents retained recovery state.')
  }

  async shutdownLiveCalls(): Promise<void> {
    for (const grant of this.resourceGrants.values()) grant.modality?.abortLiveCalls()
    await Promise.allSettled(this.closingLiveCalls.keys())
  }

  constructor(storageRoot: string, private readonly mcpConfiguration?: {
    has(manifestPath: string, asset: Readonly<McpServerAsset>): boolean
    remove(manifestPath: string, asset: Readonly<McpServerAsset>): void
    hasOAuth?(manifestPath: string, asset: Readonly<McpServerAsset>): boolean
    removeOAuth?(manifestPath: string, asset: Readonly<McpServerAsset>): boolean
    readOverride?(manifestPath: string, serverId: string): { url?: string } | undefined
    removeOverride?(manifestPath: string, serverId: string): void
  }, private readonly hasExternalReferences?: (installationId: string, manifest: ReturnType<typeof parseExtensionManifest>) => boolean | Promise<boolean>) {
    this.root = path.resolve(storageRoot)
    this.registry = new ExtensionInstallationStore(this.root)
    this.packagesRoot = path.join(this.root, 'packages')
  }

  private exclusive<T>(operation: () => Promise<T>, recover = true): Promise<T> {
    const ready = async () => {
      if (recover && !this.recoveryReady) {
        await this.recoverPackages(await this.registry.read())
        this.recoveryReady = true
      }
      return operation()
    }
    const result = this.tail.then(ready, ready)
    this.tail = result.catch(() => undefined)
    return result
  }

  /** Serialize lifecycle changes, while readers remain free to re-enter from notifications. */
  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation, operation)
    this.mutationTail = result.catch(() => undefined)
    return result
  }

  private hostVersionOverride?: string

  setHostVersion(version: string | undefined): void {
    this.hostVersionOverride = version
  }

  getHostVersion(): string {
    if (this.hostVersionOverride) return this.hostVersionOverride
    if (typeof process !== 'undefined' && typeof process.env?.HBS_HOST_VERSION === 'string' && process.env.HBS_HOST_VERSION.trim()) {
      return process.env.HBS_HOST_VERSION.trim()
    }
    return '0.1.0'
  }

  get hostRuntimeRevision(): number { return this.runtimeRevision }

  isHostRuntimeRevisionCurrent(revision: number): boolean {
    return revision === this.runtimeRevision && !this.pendingRuntimeChange
  }

  private packageRoot(extensionId: string): string {
    if (!INSTALLATION_ID.test(extensionId)) throw new ExtensionOperationError('not_found', 'Extension was not found.')
    return path.join(this.packagesRoot, extensionId)
  }

  private ensureRecovered(): Promise<void> {
    if (this.recoveryReady) return Promise.resolve()
    return this.exclusive(() => Promise.resolve())
  }

  private readonly parsedManifestCache = new WeakMap<object, ReturnType<typeof parseExtensionManifest>>()

  private parseCachedManifest(raw: unknown) {
    if (raw && typeof raw === 'object') {
      const cached = this.parsedManifestCache.get(raw)
      if (cached) return cached
      const parsed = parseExtensionManifest(raw)
      this.parsedManifestCache.set(raw, parsed)
      return parsed
    }
    return parseExtensionManifest(raw)
  }

  /** Unreadable installation records are retained and must not trigger data cleanup. */
  isInstallationRemoved(id: string) {
    const registry = this.registry.readSync()
    return !recoveryOwnerUnverified(registry, id) && !registry.installations.some(i => i.id === id && i.installed)
  }

  /** Synchronous device and workbench checks share the installation owner. */
  readWorkbenchInstallations() {
    return this.registry.readSync().installations.flatMap(record => {
      if (this.withheldBundle(record)) return []
      try {
        return [{
          id: record.id, installed: record.installed, enabled: this.availableForRuntime(record),
          generation: record.generation, installedAt: record.installedAt, contentDigest: record.contentDigest,
          lineage: installationLineage(record), executionDigest: record.executionDigest,
          compatiblePredecessor: record.compatiblePredecessor,
          configuredEnabled: record.enabled, transitioning: this.closingExtensions.has(record.id),
          manifest: this.parseCachedManifest(record.manifest),
        }]
      } catch {
        return []
      }
    })
  }

  readInferenceEngines() {
    return this.readWorkbenchInstallations().flatMap(item => !item.installed || !item.enabled ? []
      : (item.manifest.contributes.inferenceEngines ?? []).flatMap(ref => {
        try {
          const engine = readEngine(item.manifest.id, item.manifest.version, ref, file => readExtensionTextSync(this.packageRoot(item.id), file))
          const current = () => this.readWorkbenchInstallations().some(next => next.installed && next.enabled
            && next.id === item.id && next.contentDigest === item.contentDigest && next.generation === item.generation)
          return [{ ...engine, current }]
        } catch (error) {
          console.warn('[Extensions] Unavailable inference engine', item.id, ref.id, error)
          return []
        }
      }))
  }

  private blockedByMarketplace(record: StoredInstallation, installed = true): boolean {
    if (!marketplaceModeration.active || record.bundledPackageId) return false
    return marketplaceModeration.blocked({
      packageId: this.parseCachedManifest(record.manifest).id,
      origin: record.pluginOrigin ?? record.skillOrigin,
      sourceDirectory: record.sourceDirectory,
      mcp: record.mcp,
    }, installed)
  }

  async disableRevokedPackages(): Promise<string[]> {
    const disabled: string[] = []
    if (!marketplaceModeration.active) return disabled
    const registry = await this.registry.read()
    for (const record of registry.installations) {
      if (!record.installed || !record.enabled) continue
      try {
        if (!this.blockedByMarketplace(record)) continue
        await this.setEnabled(record.id, false, {
          expectedGeneration: record.generation,
          assertCurrent: () => {
            if (!this.blockedByMarketplace(record)) throw new Error('Marketplace decision changed')
          },
        })
        disabled.push(this.parseCachedManifest(record.manifest).name)
      } catch { console.warn('[marketplace] Failed to apply a package decision', record.id) }
    }
    return disabled
  }

  private availableForRuntime(record: StoredInstallation): boolean {
    return record.enabled && !this.withheldBundle(record) && !this.blockedByMarketplace(record) && !this.closingExtensions.has(record.id) && !this.packageBlocked(record.id)
      && (this.recoveryReady || !hasUnrecoveredPackageUpdate(this.root, record.id))
  }

  listRuntimeHooksSync(event?: string): ExtensionRuntimeHook[] {
    return this.registry.readSync().installations.flatMap(record => {
      try { return this.runtimeHooksForInstallation(record, event) }
      catch { return [] } // A damaged package cannot suppress hooks from independent installations.
    })
  }

  private runtimeHooksForInstallation(record: StoredInstallation, event?: string): ExtensionRuntimeHook[] {
    if (!isExtensionRecord(record.manifest) || !isExtensionRecord(record.manifest.contributes) || !Array.isArray(record.manifest.contributes.hooks)
      || !record.manifest.contributes.hooks.length) return []
    if (!record.installed || !this.availableForRuntime(record)) return []
    const manifest = this.parseCachedManifest(record.manifest)
    const packageRoot = this.packageRoot(record.id)
    let settings: Record<string, ExtensionSettingValue> | undefined
    const results: ExtensionRuntimeHook[] = []
    for (const hook of manifest.contributes.hooks ?? []) {
      if (event !== undefined && hook.event !== event) continue
      const digest = hook.type === 'command' ? hookCommandDigest(hook) : undefined
      const grant = digest ? commandHookGrant(record, hook.id, digest) : undefined
      if (hook.type === 'command' ? !grant : hook.defaultEnabled === false) continue
      const isCurrent = () => {
        const current = this.registry.readSync().installations.find(item => item.id === record.id)
        return !!current && sameInstallationIdentity(record, current) && this.availableForRuntime(current)
          && (!digest || commandHookGrant(current, hook.id, digest) === grant)
      }
      const base = { extensionId: record.id, packageId: manifest.id, generation: record.generation, packageRoot, isCurrent }
      if (hook.type === 'prompt') {
        settings ??= this.readPublicSettingsSync(record, manifest)
        results.push({ ...base, hook: { ...hook, prompt: interpolateMarkdown(hook.prompt, packageRoot, settings) }, promptTemplate: hook.prompt,
          promptSourceFiles: () => isCurrent() ? findPromptHookSourceFiles(packageRoot, hook, ['plugin.json', '.hbs/extension.json', ...ECOSYSTEM_PLUGIN_MANIFEST_PATHS]) : [] })
      } else {
        results.push({ ...base, hook, commandEnvironment: async () => {
          if (!isCurrent()) throw new ExtensionOperationError('unavailable', 'This command hook is no longer trusted and active.')
          let directory = await requireExtensionDirectory(this.root)
          for (const part of ['data', record.id, 'mcp']) {
            const child = path.join(directory, part)
            await ensureExtensionDirectory(child, directory)
            directory = child
          }
          await requireExtensionDirectory(packageRoot, this.packagesRoot)
          if (!isCurrent()) throw new ExtensionOperationError('unavailable', 'This command hook is no longer trusted and active.')
          return { PLUGIN_ROOT: packageRoot, CLAUDE_PLUGIN_ROOT: packageRoot, PLUGIN_DATA: directory, CLAUDE_PLUGIN_DATA: directory }
        } })
      }
    }
    return results
  }

  setHookTrust(input: ExtensionHookTrustRequest, assertCurrent?: () => void): Promise<InstalledExtension> {
    return this.mutate(async () => {
      const updated = await this.exclusive(async () => {
        assertCurrent?.()
        const registry = await this.registry.read(), record = this.requireInstalled(registry, input.extensionId)
        if (input.trusted && (this.packageBlocked(record.id) || this.closingExtensions.has(record.id))) {
          throw new ExtensionOperationError('unavailable', 'The installation is unavailable or has a pending lifecycle change.')
        }
        const hook = parseExtensionManifest(record.manifest).contributes.hooks?.find(item => item.id === input.hookId)
        if (hook?.type !== 'command' || typeof input.trusted !== 'boolean' || (record.generation ?? 0) !== input.generation
          || hookCommandDigest(hook) !== input.commandDigest) throw new ExtensionOperationError('unavailable', 'The displayed command hook has changed. Refresh its details before changing trust.')
        if (record.trustedCommandHooks !== undefined && !isExtensionRecord(record.trustedCommandHooks)) {
          throw new ExtensionOperationError('storage_invalid', 'Stored command hook grants are unreadable.')
        }
        const grants = (record.surfaceProjectionVersion ?? 0) >= 4 ? { ...record.trustedCommandHooks } : {}
        if (input.trusted) {
          if (commandHookGrant(record, hook.id, input.commandDigest)) return { projected: await this.project(record) }
          Object.defineProperty(grants, hook.id, { enumerable: true, configurable: true, writable: true,
            value: { commandDigest: input.commandDigest, packageDigest: record.contentDigest, grantId: randomUUID() } })
        } else delete grants[hook.id]
        const next = { ...record, trustedCommandHooks: grants, surfaceProjectionVersion: Math.max(4, record.surfaceProjectionVersion ?? 0) }
        const projected = await this.project(next)
        const change = await this.writeRegistry({ ...registry, installations: registry.installations.map(item => item.id === next.id ? next : item) },
          { assertCurrent, hookTrustOnly: true })
        return { projected, change }
      })
      await this.notifyHostRuntimeChange(updated.change)
      return updated.projected
    })
  }

  listAgentContributionsSync() {
    return this.readWorkbenchInstallations().flatMap(({ installed, enabled, manifest }) =>
      installed && enabled ? (manifest.contributes.agents ?? []).map(agent => ({ packageId: manifest.id, agent })) : [])
  }

  listPromptModuleAssets(locale: string, select?: SelectPluginPrompt, installationId?: string): PluginPromptInventory {
    const result: PluginPromptInventory = { assets: [], errors: [] }
    for (const record of this.registry.readSync().installations) {
      if (!record.installed || !this.availableForRuntime(record) || installationId !== undefined && record.id !== installationId) continue
      if (!isExtensionRecord(record.manifest) || !isExtensionRecord(record.manifest.contributes) || !record.manifest.contributes.promptModules) continue
      try {
        collectPackagePromptModules(result, this.packageRoot(record.id), record.id, parseExtensionManifest(record.manifest), locale, select)
      } catch (error) {
        result.errors.push({ kind: 'prompt-module', scope: 'profile', manifestPath: this.packageRoot(record.id), message: String(error), affectsResolution: false })
      }
    }
    return result
  }

  resolveAssistantAppSessionProfile({ extensionId, packageId, appId }: { extensionId: string; packageId?: string; appId: string }) {
    const installations = this.registry.readSync().installations.filter(item => item.installed && this.availableForRuntime(item))
    let record = installations.find(item => item.id === extensionId)
    let manifest = record ? parseExtensionManifest(record.manifest) : undefined
    if (record && packageId && manifest?.id !== packageId) {
      record = undefined
      manifest = undefined
    }
    if (!record && packageId) {
      for (const candidate of installations) {
        const parsed = parseExtensionManifest(candidate.manifest)
        if (parsed.id === packageId) {
          record = candidate
          manifest = parsed
          break
        }
      }
    }
    if (!record || !manifest) return undefined
    const app = manifest.contributes.apps.find(entry => entry.id === appId && entry.hostSurface === 'chat')
    if (!app || !app.sessionProfile) return undefined
    return this.resolveWorkspaceSessionProfile({
      extensionId: record.id,
      ...(app.workspaceSlot ? { slotId: app.workspaceSlot } : {}),
      sessionProfileId: app.sessionProfile,
    })
  }

  resolveWorkspaceSessionProfile({ extensionId, slotId, sessionProfileId }: Pick<WorkspaceSlotSelection, 'extensionId'> & { slotId?: string; sessionProfileId?: string }) {
    const record = this.registry.readSync().installations.find(item => item.id === extensionId && item.installed && this.availableForRuntime(item))
    if (!record) return undefined
    const manifest = parseExtensionManifest(record.manifest)
    const slot = manifest.contributes.workspaceSlots?.find(slot => slot.id === slotId)
    if (slotId && !slot) return undefined
    const ref = sessionProfileId ?? slot?.sessionProfile
    const profile = typeof ref === 'string' ? manifest.contributes.sessionProfiles?.find(item => item.id === ref) : ref
    if (typeof ref === 'string' && !profile) return undefined
    const modules = new Set(manifest.contributes.promptModules?.map(module => module.id))
    const mcp = readStoredMcp(record.mcp).mcp
    const services = mcp?.declarations ?? {}
    return {
      source: { extensionId, ...(slotId && { slotId }), ...(typeof ref === 'string' && { sessionProfileId: ref }), packageId: manifest.id, extensionName: manifest.name },
      envelopeMode: profile?.envelopeMode,
      builtinTools: profile?.builtinTools,
      inheritUserPreset: profile?.inheritUserPreset,
      skills: profile?.skills?.filter(id => manifest.contributes.skills?.some(skill => skill.id === id)),
      ownedSkillFiles: new Map(manifest.contributes.skills?.map(skill => [skill.id, path.join(this.packageRoot(extensionId), ...skill.entry.split('/'))])),
      defaultTags: profile?.defaultTags ?? [],
      allowedMcpTools: profile?.allowedMcpTools,
      compaction: profile?.compaction,
      compactionModuleId: profile?.compaction?.promptModule && modules.has(profile.compaction.promptModule)
        ? pluginPromptModuleId(extensionId, profile.compaction.promptModule) : undefined,
      hasMcpSelection: profile?.mcpServers !== undefined,
      ownedMcpServerIds: Object.keys(services).map(id => pluginMcpId(extensionId, id)),
      promptModuleIds: (profile?.promptModules ?? []).filter(id => modules.has(id)).map(id => pluginPromptModuleId(extensionId, id)),
      excludeBuiltinPromptModules: profile?.excludeBuiltinPromptModules ?? [],
      mcpServerIds: (profile?.mcpServers ?? []).filter(id => Object.hasOwn(services, id)).map(id => pluginMcpId(extensionId, id)),
      mcpManifestPath: this.mcpManifestPath(record, mcp),
    }
  }

  resolveAssistantMcpServers(installationId: string, declared: readonly string[]) {
    const record = this.registry.readSync().installations.find(item => item.installed && item.id === installationId && this.availableForRuntime(item))
    const local = readStoredMcp(record?.mcp).mcp?.declarations ?? {}
    return declared.map(id => Object.hasOwn(local, id) ? pluginMcpId(installationId, id) : id)
  }

  readSecretaryPortrait(preset: string) {
    return this.readSecretaryIllustration('avatars', /^preset:([a-z]+)$/u.exec(preset)?.[1] ?? 'frog')
  }

  readSecretarySticker(id: string) {
    return /^[a-z]+$/u.test(id) ? this.readSecretaryIllustration('stickers', id) : undefined
  }

  private readSecretaryIllustration(kind:'avatars'|'stickers', name:string): string | undefined {
    const source = this.readWorkbenchInstallations().find(item => item.installed && item.enabled && item.manifest.id === 'hbs.secretary')
    const record = source && this.registry.readSync().installations.find(item => item.id === source.id && this.isVerifiedBundledWorkbenchPackage(item,source.manifest))
    if (!record) return undefined
    try {
      const svg = readExtensionTextSync(this.packageRoot(record.id), 'ui/' + kind + '/' + name + '.svg')
      return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')
    } catch { return undefined }
  }

  async readAssistantSticker(id: string) {
    const [packageId,localId] = id.split('/')
    const owner = this.readWorkbenchInstallations().find(item => item.installed && item.enabled && item.manifest.id === packageId)
    const entry = owner?.manifest.contributes.assistantExtensions?.stickers?.find(item => item.id === localId)
    if (!owner || !entry) throw new Error('表情包已停用。')
    const opened = await openExtensionFile(this.packageRoot(owner.id),entry.path)
    try {
      const bytes = await opened.handle.readFile()
      return 'data:'+stickerMime(bytes)+';base64,'+bytes.toString('base64')
    } finally { await opened.handle.close() }
  }

  readAssistantSpecialistPrompt(packageId: string, id: string) {
    const owner = this.readWorkbenchInstallations().find(item => item.installed && item.enabled && item.manifest.id === packageId)
    const entry = owner?.manifest.contributes.assistantExtensions?.specialists?.find(item => item.id === id)
    return owner && entry?.promptPath ? readExtensionTextSync(this.packageRoot(owner.id), entry.promptPath) : undefined
  }

  readAgentInstructionsSync(packageId: string, agentId: string): string | undefined {
    const owner = this.readWorkbenchInstallations().find(item => item.installed && item.enabled && item.manifest.id === packageId)
    const agent = owner?.manifest.contributes.agents?.find(item => item.id === agentId)
    if (!owner || !agent) return undefined
    const root = this.packageRoot(owner.id)
    const body = readAgentMarkdownBody(readExtensionTextSync(root, agent.entry))
    return interpolateMarkdown(body, root, this.readPublicSettingsSync(owner, owner.manifest))
  }

  readProviderAdapterProtocolSync(packageId: string, adapterId: string) {
    for (const record of this.registry.readSync().installations) {
      if (!record.installed || !record.enabled || this.closingExtensions.has(record.id) || this.packageBlocked(record.id)) continue
      try {
        const manifest = parseExtensionManifest(record.manifest)
        if (manifest.id !== packageId) continue
        return manifest.contributes.providerAdapters?.find(item => item.id === adapterId)?.baseProtocol
      } catch {
        continue
      }
    }
    return undefined
  }

  readProviderAdapter(packageId: string, adapterId: string) {
    return this.exclusive(async () => {
      for (const record of (await this.registry.read()).installations) {
        if (!record.installed || !record.enabled || this.closingExtensions.has(record.id) || this.packageBlocked(record.id)) continue
        const manifest = parseExtensionManifest(record.manifest)
        if (manifest.id !== packageId) continue
        const contribution = manifest.contributes.providerAdapters?.find(item => item.id === adapterId)
        if (!contribution) return undefined
        let scriptSource: string | undefined
        if (contribution.script) {
          try { scriptSource = await readExtensionText(this.packageRoot(record.id), contribution.script) }
          catch (error) {
            throw new ExtensionOperationError(error instanceof ExtensionOperationError ? error.code : isMissingExtensionFile(error) ? 'not_found' : 'unavailable',
              `无法读取渠道协议适配器 ${packageId}:${adapterId} 的包内脚本。`)
          }
        }
        const isCurrent = () => {
          const current = this.registry.readSync().installations.find(item => item.id === record.id)
          return !this.closingExtensions.has(record.id) && !this.packageBlocked(record.id) && sameInstallationIdentity(record, current)
        }
        return { contribution, ...(scriptSource === undefined ? {} : { scriptSource }), isCurrent }
      }
      return undefined
    })
  }

  private async recoverPackageUpdate(id: string): Promise<void> {
    const registry = await this.registry.read()
    if (recoveryOwnerUnverified(registry, id)) throw new ExtensionOperationError('storage_invalid', 'The package owner could not be verified. Recovery materials have been retained.')
    const state = registry.installations.find(entry => entry.id === id)
    const issue = await recoverExtensionPackageUpdate(this.root, id, state)
    if (issue) this.packageRecoveryIssues.set(id, issue)
    else this.packageRecoveryIssues.delete(id)
    if (issue?.blocked) throw new ExtensionOperationError('storage_invalid', issue.message)
  }

  private async recoverPackages(registry: InstallationRegistry) {
    this.packageRecoveryIssues = await recoverExtensionPackageUpdates(this.root, registry.installations, id => recoveryOwnerUnverified(registry, id))
    await this.refreshPortableContributions(registry)
  }

  /** Reproject previously unsupported contributions from verified, retained package bytes. */
  private async refreshPortableContributions(registry: InstallationRegistry) {
    const installations = [...registry.installations]
    let changed = false
    for (const [index, record] of installations.entries()) {
      const portable = record.manifestFormat === 'agent-plugin'
      const refreshMarkdown = portable && record.bundledCapabilities.commands === undefined
      const refreshSurfaces = portable && record.surfaceProjectionVersion === undefined
      const refreshAdapters = portable && (refreshSurfaces || record.surfaceProjectionVersion === 2)
      const refreshHooks = (record.surfaceProjectionVersion ?? 0) < 4
      if (!record.installed || record.skillOrigin || (!portable && record.manifestFormat !== 'hbs-v1') || !record.contentDigest
        || (!refreshMarkdown && !refreshHooks) || this.packageBlocked(record.id)) continue
      try {
        const root = this.packageRoot(record.id)
        if (!portable) {
          // Old native manifests retain their declarations. Only a separate ecosystem
          // file needs rediscovery, so leave existing native packages without one intact.
          const file = await openExtensionFile(root, 'hooks/hooks.json')
          await file.handle.close()
        }
        const inspected = await inspectExtensionBundle(root)
        if (inspected.contentDigest !== record.contentDigest) continue
        const retained = parseExtensionManifest(record.manifest)
        const loaded = await readExtensionPackage(root, inspected.files.map(file => file.path), { fallbackName: retained.id })
        if (loaded.manifest.id !== retained.id || !isExtensionRecord(record.manifest) || !isExtensionRecord(record.manifest.contributes)) continue
        const refreshed = (item: ExtensionDiagnostic) => refreshMarkdown && /^(?:commands|slashCommands|agents)(?::|$)/u.test(item.component)
          || refreshSurfaces && /^(?:actions|widgets)(?::|$)/u.test(item.component)
          || refreshAdapters && /^providerAdapters(?::|$)/u.test(item.component)
          || refreshHooks && /^hooks(?::|$)/u.test(item.component)
        const diagnostics = loaded.diagnostics.filter(refreshed)
        const surfaceContributions = refreshSurfaces
          ? surfaceContributionsForApps(
              loaded.manifest.contributes,
              new Set(retained.contributes.apps.map(app => app.id)),
              diagnostics,
              new Set(retained.contributes.apps.filter(app => app.hostSurface === 'chat').map(app => app.id)),
            )
          : {}
        const commands = refreshMarkdown ? availableSlashCommands(loaded.manifest.contributes.slashCommands ?? [], retained.contributes.apps, diagnostics) : []
        const agents = loaded.manifest.contributes.agents ?? []
        const sensitive = new Set(loaded.diagnostics.filter(item => item.code === 'sensitive_user_config_omitted' && item.component.startsWith('settings:'))
          .map(item => item.component.slice('settings:'.length)))
        const rawSettings = record.manifest.contributes.settings
        installations[index] = {
          ...record,
          ...(refreshHooks ? { surfaceProjectionVersion: 4, trustedCommandHooks: undefined } : {}),
          ...(refreshMarkdown ? { bundledCapabilities: { ...record.bundledCapabilities, commands: commands.length > 0, agents: agents.length > 0 } } : {}),
          manifest: { ...record.manifest, contributes: { ...record.manifest.contributes,
            ...(refreshMarkdown && sensitive.size && Array.isArray(rawSettings) ? { settings: rawSettings.filter((setting: unknown) =>
              !isExtensionRecord(setting) || typeof setting.id !== 'string' || !sensitive.has(setting.id.trim())) } : {}),
            ...(refreshMarkdown ? { slashCommands: commands, agents } : {}), ...surfaceContributions,
            ...(refreshAdapters && loaded.manifest.contributes.providerAdapters ? { providerAdapters: loaded.manifest.contributes.providerAdapters } : {}),
            ...(refreshHooks && loaded.manifest.contributes.hooks ? { hooks: loaded.manifest.contributes.hooks } : {}) } },
          diagnostics: [...(record.diagnostics ?? []).filter(item => !refreshed(item)), ...diagnostics],
        }
        changed = true
      } catch {
        // Unreadable retained packages keep their existing capabilities and data.
      }
    }
    if (changed) {
      // This upgrades derived metadata only, before the first
      // asynchronous consumer. Keep independent runtime grants and listeners untouched.
      try {
        await this.registry.write({ ...registry, installations })
      } catch (error) {
        console.warn('[Extensions] Could not persist the updated portable contributions.', error)
      }
    }
  }

  private packageBlocked(id: string): boolean {
    return this.packageRecoveryIssues.get(id)?.blocked === true
  }

  /** Notifications release runtime file handles outside the registry lock, before content replacement. */
  private async publishRuntimeSnapshot(registry: InstallationRegistry, extensionId: string): Promise<void> {
    if (!registry.installations.some(entry => entry.id === extensionId && parseExtensionManifest(entry.manifest).contributes.tools?.length)) {
      await this.notifyHostRuntimeChange(this.pendingRuntimeChange)
      return
    }
    await this.notifyHostRuntimeChange(this.stageRuntimeChange(registry, 'transition'))
  }

  private stageRuntimeChange(registry: InstallationRegistry, phase: 'transition' | 'committed'): ExtensionHostRuntimeChange {
    const runtimes = registry.installations.filter(entry => entry.installed).flatMap(entry => {
      const manifest = parseExtensionManifest(entry.manifest)
      const tools = manifest.contributes.tools
      if (!tools?.length) return []
      // A transition withdraws the old runtime before replacement. A committed
      // installation already describes the replacement, even during teardown.
      const closing = phase === 'transition' && this.closingExtensions.has(entry.id)
      return [Object.freeze({
        id: entry.id, packageId: manifest.id, version: manifest.version,
        enabled: entry.enabled && !closing && !this.packageBlocked(entry.id),
        tools: Object.freeze(tools.map(tool => Object.freeze({ ...tool }))),
      })]
    })
    this.pendingRuntimeChange = Object.freeze({ revision: ++this.runtimeRevision, runtimes: Object.freeze(runtimes) })
    return this.pendingRuntimeChange
  }

  private async writeRegistry(registry: InstallationRegistry, options?: { assertCurrent?: () => void; hookTrustOnly?: boolean }): Promise<ExtensionHostRuntimeChange | undefined> {
    const previousRegistry = await this.registry.read()
    const identity = (value: InstallationRegistry) => JSON.stringify(value.installations.filter((entry) => entry.installed && parseExtensionManifest(entry.manifest).contributes.tools?.length).map((entry) => ({ id: entry.id, enabled: entry.enabled, manifest: entry.manifest, generation: entry.generation, contentDigest: entry.contentDigest })))
    const changed = identity(previousRegistry) !== identity(registry)
    await this.registry.write(registry, options?.assertCurrent)
    this.notifyInstallationsChanged()
    for (const record of options?.hookTrustOnly ? [] : registry.installations) {
      const previous = previousRegistry.installations.find(item => item.id === record.id)
      if (JSON.stringify(previous) !== JSON.stringify(record)) {
        const previousIds = Object.keys(readStoredMcp(previous?.mcp).mcp?.declarations ?? {})
        const currentIds = Object.keys(readStoredMcp(record.mcp).mcp?.declarations ?? {})
        for (const localId of new Set([...previousIds, ...currentIds])) this.pendingMcpChanges.add(pluginMcpId(record.id, localId))
      }
    }
    if (changed) {
      // Admission is revoked in the same storage transaction, before any reader
      // or callback can reuse an old runtime. This revision is process-local.
      this.stageRuntimeChange(registry, 'committed')
    }
    return this.pendingRuntimeChange
  }

  private async flushPendingMcpChanges(): Promise<void> {
    const serverIds = [...this.pendingMcpChanges]
    if (!serverIds.length) return
    try {
      await Promise.all([...this.mcpListeners].map(async (listener) => {
        try {
          await listener(serverIds)
        } catch (error) {
          console.error('[extensions] MCP runtime change listener failed:', error)
        }
      }))
    } finally {
      for (const id of serverIds) this.pendingMcpChanges.delete(id)
    }
  }

  private async notifyHostRuntimeChange(change: ExtensionHostRuntimeChange | undefined): Promise<void> {
    const [runtimeOutcomes] = await Promise.all([
      Promise.allSettled(change ? [...this.changeListeners].map(async (listener) => listener(change)) : []),
      this.flushPendingMcpChanges(),
    ])
    const rejected = runtimeOutcomes.find((item): item is PromiseRejectedResult => item.status === 'rejected')
    if (rejected) throw rejected.reason
    if (this.pendingRuntimeChange === change) this.pendingRuntimeChange = undefined
  }

  private requireInstalled(registry: InstallationRegistry, extensionId: string, enabled = false): StoredInstallation {
    const record = registry.installations.find((entry) => entry.id === extensionId && entry.installed)
    if (!record) throw new ExtensionOperationError('not_found', 'Extension was not found.')
    if (enabled && this.withheldBundle(record)) throw new ExtensionOperationError('unavailable', 'This bundled plugin is unavailable in this build.')
    if (enabled && this.blockedByMarketplace(record)) throw new ExtensionOperationError('disabled', '此版本已被插件市场撤销信任。')
    if (enabled && this.packageBlocked(extensionId)) throw new ExtensionOperationError('unavailable', this.packageRecoveryIssues.get(extensionId)!.message)
    if (enabled && this.closingExtensions.has(extensionId)) throw new ExtensionOperationError('unavailable', 'This extension is closing or being updated.')
    if (enabled && !record.enabled) throw new ExtensionOperationError('disabled', 'This extension is disabled.')
    return record
  }

  private async readSettingsDocument(extensionId: string): Promise<Record<string, unknown> & { values: Record<string, unknown> }> {
    try {
      const document = requireExtensionStorageDocument(await readExtensionJson(this.root, `data/${extensionId}/settings.json`), 'Extension settings')
      if (!isExtensionRecord(document.values)) throw new ExtensionOperationError('storage_invalid', 'Extension settings are invalid.')
      return { ...document, values: document.values }
    } catch (error) {
      if (isMissingExtensionFile(error)) return { schemaVersion: 1, values: {} }
      throw error
    }
  }

  private revokeIconGrant(extensionId: string): void {
    const token = this.iconTokens.get(extensionId)
    if (token) {
      this.iconTokens.delete(extensionId)
      this.iconGrants.delete(token)
    }
  }

  private issueIconUrls(
    record: StoredInstallation,
    manifest: ExtensionManifestV1,
  ): { readonly iconUrl?: string; readonly iconDarkUrl?: string } {
    const iconPaths = Array.from(
      new Set([manifest.icon, manifest.iconDark].filter((value): value is string => Boolean(value))),
    )
    if (!record.installed || iconPaths.length === 0) {
      this.revokeIconGrant(record.id)
      return {}
    }
    let token = this.iconTokens.get(record.id)
    if (!token) {
      token = randomUUID()
      this.iconTokens.set(record.id, token)
    }
    this.iconGrants.set(token, { extensionId: record.id, packageRoot: this.packageRoot(record.id), iconPaths })
    const revision = record.contentDigest ?? `${record.generation ?? 0}:${manifest.version}`
    const toUrl = (iconPath: string) => {
      const encodedPath = iconPath.split('/').map(encodeURIComponent).join('/')
      return `${EXTENSION_RESOURCE_SCHEME}://${token}/${encodedPath}?v=${encodeURIComponent(revision)}`
    }
    return {
      ...(manifest.icon ? { iconUrl: toUrl(manifest.icon) } : {}),
      ...(manifest.iconDark ? { iconDarkUrl: toUrl(manifest.iconDark) } : {}),
    }
  }

  private async projectSettings(record: StoredInstallation, manifest: ExtensionManifestV1, diagnostics?: ExtensionDiagnostic[]) {
    const values = await this.readSettingsDocument(record.id).then(saved => saved.values, () => {
      diagnostics?.push({ component: 'settings', severity: 'error', code: 'settings_unreadable', message: 'Stored extension settings could not be read. Existing data has been retained.' })
      return undefined
    })
    return !values ? {} : Object.fromEntries(manifest.contributes.settings.flatMap((setting) => {
      const value = Object.hasOwn(values, setting.id) ? values[setting.id] : setting.default
      if (!acceptsExtensionSetting(setting, value)) {
        diagnostics?.push({ component: `settings:${setting.id}`, severity: 'error', code: 'settings_unreadable',
          message: 'Stored extension setting does not match its declared type. Existing data has been retained.' })
        return []
      }
      return [[setting.id, value as ExtensionSettingValue] as const]
    }))
  }

  private async project(record: StoredInstallation, includeUserData = true, packageRootOverride?: string): Promise<InstalledExtension> {
    const contributionDiagnostics: ExtensionDiagnostic[] = []
    const manifest = parseExtensionManifest(record.manifest, contributionDiagnostics)
    // Resolve the current mount in memory. A path change alone must not
    // rewrite settings or replace a running package with the same content.
    const bundle = record.bundledPackageId === manifest.id && this.bundledWorkbenchSources.get(manifest.id)
    const sourceDirectory = bundle && bundle.digest === record.contentDigest ? bundle.directory : record.sourceDirectory
    const { iconUrl, iconDarkUrl } = this.issueIconUrls(record, manifest)
    const diagnostics: ExtensionDiagnostic[] = [...record.diagnostics ?? []]
    if (record.trustedCommandHooks !== undefined && !isExtensionRecord(record.trustedCommandHooks)) {
      diagnostics.push({ component: 'hooks', severity: 'warning', code: 'hook_trust_unavailable', message: 'Stored command hook grants are unreadable.' })
    }
    diagnostics.push(...contributionDiagnostics.filter(item => !diagnostics.some(prior => prior.component === item.component && prior.message === item.message)))
    if (readStoredMcp(record.mcp).unreadable) diagnostics.push(MCP_STORAGE_DIAGNOSTIC)
    if (manifest.contributes.hostRuntime) diagnostics.push({ component: 'hostRuntime', severity: 'error', code: 'unsupported_contribution',
      message: '此旧版插件使用已退役的宿主接口，需要更新插件包。启用选择、设置和数据已保留。' })
    const recovery = this.packageRecoveryIssues.get(record.id)
    if (record.installed && record.manifestFormat === 'agent-plugin' && !record.skillOrigin && record.contentDigest
      && record.bundledCapabilities.commands === undefined && this.recoveryReady && !recovery?.blocked) {
      diagnostics.push({ component: 'markdown', severity: 'warning', code: 'markdown_projection_unavailable',
        message: 'Markdown contributions could not be refreshed from the verified installation. Existing data has been retained.' })
    }
    if (record.installed && record.manifestFormat === 'agent-plugin' && !record.skillOrigin && record.contentDigest
      && record.surfaceProjectionVersion === undefined && this.recoveryReady && !recovery?.blocked) {
      diagnostics.push({ component: 'widgets', severity: 'warning', code: 'surface_projection_unavailable',
        message: 'Widget and action contributions could not be refreshed from the verified installation.' })
    }
    if (record.installed && record.manifestFormat === 'agent-plugin' && !record.skillOrigin && record.contentDigest
      && record.surfaceProjectionVersion === 2 && this.recoveryReady && !recovery?.blocked) {
      diagnostics.push({ component: 'providerAdapters', severity: 'warning', code: 'adapter_projection_unavailable',
        message: 'Protocol adapters could not be refreshed from the verified installation.' })
    }
    if (record.installed && record.manifestFormat === 'agent-plugin' && !record.skillOrigin && record.contentDigest
      && record.surfaceProjectionVersion === 3 && this.recoveryReady && !recovery?.blocked) {
      diagnostics.push({ component: 'hooks', severity: 'warning', code: 'hook_projection_unavailable',
        message: 'Hook contributions could not be refreshed from the verified installation.' })
    }
    if (recovery) diagnostics.push({ component: 'package', severity: recovery.blocked ? 'error' : 'warning',
      code: recovery.blocked ? 'recovery_blocked' : 'cleanup_pending', message: recovery.message })
    const settings = includeUserData ? await this.projectSettings(record, manifest, diagnostics) : {}
    const hasData = includeUserData ? await this.hasStoredData(record).catch(() => {
      diagnostics.push({ component: 'data', severity: 'warning', code: 'data_status_unavailable', message: 'Stored extension data could not be inspected. Existing data has been retained.' })
      return true
    }) : undefined
    let resolvedStyles: Record<string, string> | undefined
    if (record.installed && !recovery?.blocked && manifest.contributes.styles?.length) {
      const packageRoot = packageRootOverride ?? this.packageRoot(record.id)
      let protectedResources: ExtensionProtectedResources | undefined
      try {
        protectedResources = (await inspectExtensionCapabilityResources(packageRoot, undefined, manifest.contributes.skills?.map((skill) => skill.entry))).protectedResources
      } catch (error) {
        diagnostics.push({
          component: 'styles',
          severity: 'error',
          code: error instanceof ExtensionOperationError ? error.code : 'invalid_package_path',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      if (protectedResources) {
        const loadedStyles: Record<string, string> = {}
        for (const style of manifest.contributes.styles) {
          if (isProtectedExtensionResource(protectedResources, style.path)) {
            diagnostics.push({
              component: `styles:${style.id}`,
              severity: 'error',
              code: 'invalid_package_path',
              message: 'A plugin stylesheet cannot expose Host plugin or capability resources.',
            })
            continue
          }
          try {
            const rawCss = await readExtensionText(packageRoot, style.path)
            if (rawCss.includes('\0')) {
              diagnostics.push({
                component: `styles:${style.id}`,
                severity: 'error',
                code: 'invalid_manifest',
                message: 'Plugin stylesheet cannot contain NUL bytes.',
              })
              continue
            }
            const sanitized = sanitizeExtensionCss(rawCss)
            if (sanitized.strippedImports > 0) {
              diagnostics.push({
                component: `styles:${style.id}`,
                severity: 'warning',
                code: 'stripped_css_import',
                message: `Ignored ${sanitized.strippedImports} external @import rule(s) in ${style.path}.`,
              })
            }
            loadedStyles[style.id] = sanitized.css
          } catch (error) {
            diagnostics.push({
              component: `styles:${style.id}`,
              severity: 'error',
              code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
              message: error instanceof Error ? error.message : String(error),
            })
          }
        }
        if (Object.keys(loadedStyles).length > 0) {
          resolvedStyles = loadedStyles
        }
      }
    }
    if (record.installed && !recovery?.blocked && manifest.contributes.languagePacks?.length) {
      const packageRoot = packageRootOverride ?? this.packageRoot(record.id)
      let protectedResources: ExtensionProtectedResources | undefined
      try {
        protectedResources = (await inspectExtensionCapabilityResources(packageRoot, undefined, manifest.contributes.skills?.map((skill) => skill.entry))).protectedResources
      } catch (error) {
        diagnostics.push({
          component: 'languagePacks',
          severity: 'error',
          code: error instanceof ExtensionOperationError ? error.code : 'invalid_package_path',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      if (protectedResources) {
        const checkPackJson = async (component: string, relPath: string) => {
          if (isProtectedExtensionResource(protectedResources!, relPath)) {
            diagnostics.push({
              component,
              severity: 'error',
              code: 'invalid_package_path',
              message: 'A language pack file cannot expose Host plugin or capability resources.',
            })
            return
          }
          try {
            const rawText = await readExtensionText(packageRoot, relPath)
            if (rawText.includes('\0')) {
              diagnostics.push({ component, severity: 'error', code: 'invalid_manifest', message: `${relPath} cannot contain NUL bytes.` })
              return
            }
            const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/u, ''))
            if (!isExtensionRecord(parsed)) {
              diagnostics.push({ component, severity: 'error', code: 'invalid_manifest', message: `${relPath} must be a JSON object of string messages.` })
            }
          } catch (error) {
            diagnostics.push({
              component,
              severity: 'error',
              code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
              message: error instanceof Error ? error.message : String(error),
            })
          }
        }
        for (const pack of manifest.contributes.languagePacks) {
          const comp = `languagePacks:${pack.id}`
          await checkPackJson(comp, pack.messages)
          if (pack.sourceOverrides) await checkPackJson(comp, pack.sourceOverrides)
          for (const pluginRelPath of Object.values(pack.pluginMessages ?? {})) {
            await checkPackJson(comp, pluginRelPath)
          }
        }
      }
    }
    let shellCustomization: ExtensionShellCustomizationState | undefined
    if (includeUserData) {
      const savedCustomization = await this.readShellCustomizationDocument(record.id).catch(() => {
        diagnostics.push({
          component: 'shellCustomization',
          severity: 'error',
          code: 'customization_unreadable',
          message: 'Stored extension shell customization could not be read. Existing data has been retained.',
        })
        return undefined
      })
      if (
        savedCustomization
        && (
          savedCustomization.updatedAt !== null
          || savedCustomization.css.length > 0
          || savedCustomization.sidebarSide !== null
          || savedCustomization.dockSide !== null
        )
      ) {
        shellCustomization = {
          css: savedCustomization.css,
          sidebarSide: savedCustomization.sidebarSide,
          dockSide: savedCustomization.dockSide,
          strippedImports: savedCustomization.strippedImports,
          updatedAt: savedCustomization.updatedAt,
        }
      }
    }
    return {
      id: record.id,
      packageId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      ...(manifest.description === undefined ? {} : { description: manifest.description }),
      ...(iconUrl ? { iconUrl } : {}),
      ...(iconDarkUrl ? { iconDarkUrl } : {}),
      ...(manifest.i18n ? { i18n: manifest.i18n } : {}),
      enabled: record.enabled,
      installedAt: record.installedAt,
      source: record.skillOrigin?.source.kind ?? record.pluginOrigin?.source.kind ?? 'local',
      ...(record.skillOrigin ? { skillOrigin: record.skillOrigin } : {}),
      ...(record.pluginOrigin ? { pluginOrigin: parsePluginPackageOrigin(record.pluginOrigin) } : {}),
      sourceStatus: sourceDirectory || record.skillOrigin || record.pluginOrigin ? 'bound' : 'unbound',
      ...(sourceDirectory ? {
        sourceDirectory,
        ...(isManagedAuthoringPluginSourcePath(sourceDirectory) ? { managedAuthoringSource: true } : {}),
      } : {}),
      ...(record.bundledPackageId ? { bundledPackage: true } : {}),
      ...(isLocalDevPluginRecord(record) ? { devAutoReload: record.devAutoReload ?? true } : {}),
      ...(record.updatePolicy ? { updatePolicy: record.updatePolicy } : {}),
      ...(manifest.minHostVersion ? { minHostVersion: manifest.minHostVersion } : {}),
      contributes: manifest.contributes.slashCommands ? { ...manifest.contributes,
        slashCommands: recovery?.blocked ? [] : resolveSlashCommandTemplates(manifest.contributes.slashCommands, this.packageRoot(record.id), settings),
      } : manifest.contributes,
      settings,
      ...(manifest.contributes.hooks?.some(hook => hook.type === 'command') ? {
        hookTrust: Object.fromEntries(manifest.contributes.hooks.flatMap(hook => {
          if (hook.type !== 'command') return []
          const commandDigest = hookCommandDigest(hook)
          return [[hook.id, { commandDigest, trusted: !!commandHookGrant(record, hook.id, commandDigest) }]]
        })),
      } : {}),
      ...(resolvedStyles ? { resolvedStyles } : {}),
      ...(shellCustomization ? { shellCustomization } : {}),
      ...(hasData === undefined ? {} : { hasData }),
      bundledCapabilities: { ...record.bundledCapabilities },
      ...(record.manifestFormat ? { manifestFormat: record.manifestFormat, contentDigest: record.contentDigest, generation: record.generation } : {}),
      ...(record.manifestFormat || diagnostics.length ? { diagnostics } : {}),
    }
  }

  private async snapshot(registry: InstallationRegistry): Promise<ExtensionsSnapshot> {
    let unavailableInstallations = quarantinedInstallationCount(registry)
    const retained: NonNullable<ExtensionsSnapshot['retained']>[number][] = []
    for (const entry of registry.installations.filter(item => !item.installed)) {
      if (this.withheldBundle(entry)) continue
      try {
        const manifest = parseExtensionManifest(entry.manifest)
        const packageSource = (entry.pluginOrigin ?? entry.skillOrigin)?.source
        retained.push({
          id: entry.id,
          packageId: manifest.id,
          name: manifest.name,
          hasData: await this.hasStoredData(entry),
          managedSkill: Boolean(entry.skillOrigin),
          generation: entry.generation,
          sourceStatus: entry.sourceDirectory || packageSource ? 'bound' as const : 'unbound' as const,
          ...(entry.sourceDirectory ? { sourceDirectory: entry.sourceDirectory } : {}),
          ...(packageSource ? { packageSource } : {}),
        })
      } catch {
        unavailableInstallations += 1
      }
    }
    const extensions: InstalledExtension[] = []
    for (const entry of registry.installations.filter((item) => item.installed)) {
      if (this.withheldBundle(entry)) continue
      try {
        extensions.push(await this.project(entry))
      } catch {
        unavailableInstallations += 1
      }
    }
    return {
      extensions,
      ...(retained.length ? { retained } : {}),
      ...(unavailableInstallations ? { unavailableInstallations } : {}),
    }
  }

  /** Device discovery consumes declarations and selected settings from the same registry read. */
  listControlContributions(settingsFor?: ExtensionToolContribution['capability']) {
    return this.exclusive(async () => {
      const sources: Pick<InstalledExtension, 'id' | 'enabled' | 'contributes' | 'settings'>[] = []
      for (const record of (await this.registry.read()).installations) {
        if (!record.installed) continue
        try {
          const manifest = parseExtensionManifest(record.manifest)
          const settings = record.enabled && settingsFor && manifest.contributes.tools?.some(tool => tool.capability === settingsFor)
            ? await this.projectSettings(record, manifest) : {}
          sources.push({ id: record.id, enabled: record.enabled, contributes: manifest.contributes, settings })
        } catch {
          // A malformed installation is isolated just as it is in the management snapshot.
        }
      }
      return sources
    })
  }

  list(): Promise<ExtensionsSnapshot> {
    return this.exclusive(async () => this.snapshot(await this.registry.read()))
  }

  /** Bundled reconciliation needs uninstall intent even when no user data remains. */
  observeUninstallChoices() {
    return this.exclusive(async () => readUninstallChoices(await this.registry.read()))
  }

  async uninstalledPackageIds(): Promise<readonly string[]> {
    return [...(await this.observeUninstallChoices()).packageIds]
  }

  private mcpManifestPath(record: StoredInstallation, mcp?: StoredMcp): string {
    const sourceFile = (mcp ?? readStoredMcp(record.mcp).mcp)?.sourceFiles?.[0] ?? 'mcp.json'
    return path.join(this.packageRoot(record.id), ...sourceFile.split('/'))
  }

  private readPublicSettingsSync(record: Pick<StoredInstallation, 'id'>, manifest: ExtensionManifestV1): Record<string, ExtensionSettingValue> {
    if (!manifest.contributes.settings.length) return {}
    let savedValues: Record<string, unknown> = {}
    try {
      const doc = readExtensionJsonSync(this.root, `data/${record.id}/settings.json`)
      if (isExtensionRecord(doc) && doc.schemaVersion === 1 && isExtensionRecord(doc.values)) {
        savedValues = doc.values
      }
    } catch {
      // Missing or unreadable settings fall back to declared public defaults.
    }
    return Object.fromEntries(manifest.contributes.settings.flatMap((setting) => {
      const candidate = Object.hasOwn(savedValues, setting.id) ? savedValues[setting.id] : setting.default
      return acceptsExtensionSetting(setting, candidate)
        ? [[setting.id, candidate as ExtensionSettingValue] as const]
        : [[setting.id, setting.default] as const]
    }))
  }

  private async hasStoredData(record: StoredInstallation): Promise<boolean> {
    if (this.taskStorage?.hasData(record.id) || this.capabilityStorage?.hasData(record.id)) return true
    // Unknown fields in a supported registry version may be future user state.
    // Preserve them by default; only explicit data clearing discards the record.
    if (hasUnknownInstallationData(record)) return true
    const storedMcp = readStoredMcp(record.mcp)
    if (storedMcp.unreadable) return true
    if (await hasExtensionData(this.root, record.id) || await this.hasAgentData?.(record.id)) return true
    if (!this.mcpConfiguration) return false
    const manifestPath = this.mcpManifestPath(record, storedMcp.mcp)
    const remoteAssets = this.remoteMcpAssets(record)
    if (remoteAssets.some(asset => this.mcpConfiguration!.has(manifestPath, asset) || this.mcpConfiguration!.hasOAuth?.(manifestPath, asset) === true)) return true
    for (const [localId] of Object.entries(storedMcp.mcp?.declarations ?? {})) {
      const serverId = pluginMcpId(record.id, localId)
      if (this.mcpConfiguration.readOverride?.(manifestPath, serverId) !== undefined) return true
    }
    return false
  }

  private clearAgentData: (id: string) => Promise<void> = async () => {}
  private taskStorage?: { hasData(id: string): boolean; clear(id: string): void }
  private capabilityStorage?: NonNullable<ExtensionManager['taskStorage']>
  setCapabilityStorage(storage: NonNullable<ExtensionManager['taskStorage']>) { this.capabilityStorage = storage }
  setTaskStorage(storage: NonNullable<ExtensionManager['taskStorage']>) { this.taskStorage = storage }
  private hasAgentData?: (id: string) => Promise<boolean>
  setAgentDataCleaner(clean: (id: string) => Promise<void>, hasData: (id: string) => Promise<boolean>) { this.clearAgentData = clean; this.hasAgentData = hasData }

  private async removeStoredData(record: StoredInstallation, onCommitted?: () => void): Promise<void> {
    await this.clearAgentData(record.id)
    if (this.taskStorage?.hasData(record.id)) { this.taskStorage.clear(record.id); onCommitted?.() }
    if (this.capabilityStorage?.hasData(record.id)) { this.capabilityStorage.clear(record.id); onCommitted?.() }
    const storedMcp = readStoredMcp(record.mcp)
    const remoteAssets = this.remoteMcpAssets(record)
    const dataRoot = path.join(this.root, 'data')
    try {
      await requireExtensionDirectory(dataRoot)
      await requireExtensionDirectory(path.join(dataRoot, record.id))
      await removeExtensionPackageDirectory(dataRoot, path.join(dataRoot, record.id))
      onCommitted?.()
    } catch (error) { if (!isMissingExtensionFile(error)) throw error }
    // Only this installation's connection configuration and OAuth grants are removed.
    // Shared credential-vault entries and independently connected services keep their owners.
    const manifestPath = this.mcpManifestPath(record, storedMcp.mcp)
    if (this.mcpConfiguration) {
      for (const asset of remoteAssets) {
        if (this.mcpConfiguration.removeOAuth?.(manifestPath, asset)) onCommitted?.()
        if (this.mcpConfiguration.has(manifestPath, asset)) { this.mcpConfiguration.remove(manifestPath, asset); onCommitted?.() }
      }
      for (const [localId, declaration] of Object.entries(storedMcp.mcp?.declarations ?? {})) {
        const serverId = pluginMcpId(record.id, localId)
        const override = this.mcpConfiguration.readOverride?.(manifestPath, serverId)
        if (override === undefined) continue
        if (declaration.type === 'streamable-http' && override.url) {
          const overriddenAsset: McpServerAsset = {
            id: serverId, kind: 'mcp-server', schemaVersion: 1, version: '1', name: serverId,
            source: 'local', scope: 'global', enabled: true, transport: 'http', url: override.url,
          }
          if (this.mcpConfiguration.removeOAuth?.(manifestPath, overriddenAsset)) onCommitted?.()
          if (this.mcpConfiguration.has(manifestPath, overriddenAsset)) {
            this.mcpConfiguration.remove(manifestPath, overriddenAsset)
            onCommitted?.()
          }
        }
        this.mcpConfiguration.removeOverride?.(manifestPath, serverId)
        onCommitted?.()
      }
    }
  }

  clearData(extensionId: string, guard?: { expectedGeneration?: number; assertCurrent(): void; onCommitted?(): void }): Promise<ExtensionsSnapshot> {
    return this.mutate(async () => {
      try {
        const committed = await this.exclusive(async () => {
          guard?.assertCurrent()
          const registry = await this.registry.read()
          const record = registry.installations.find(entry => entry.id === extensionId)
          if (!record) throw new ExtensionOperationError('not_found', 'Retained plugin data was not found.')
          if (record.installed) throw new ExtensionOperationError('unavailable', 'Uninstall the plugin before clearing its retained data.')
          if (guard?.expectedGeneration !== undefined && record.generation !== guard.expectedGeneration) throw new ExtensionOperationError('unavailable', 'The installation changed after approval.')
          const chosen = recordUninstallChoice(registry, parseExtensionManifest(record.manifest).id)
          guard?.assertCurrent()
          await this.removeStoredData(record, guard?.onCommitted)
          const next = { ...chosen, installations: chosen.installations.filter(entry => entry.id !== extensionId) }
          const change = await this.writeRegistry(next)
          guard?.onCommitted?.()
          return { snapshot: await this.snapshot(next), change }
        })
        await this.notifyHostRuntimeChange(committed.change)
        return committed.snapshot
      } finally {
        if (this.pendingMcpChanges.size > 0) {
          await this.flushPendingMcpChanges()
        }
      }
    })
  }

  resolveToolContribution(capability: ExtensionToolContribution['capability'], installationId?: string) {
    const observed = this.exclusive(async () => {
      for (const record of (await this.registry.read()).installations.filter(entry => entry.installed && entry.enabled && !this.closingExtensions.has(entry.id) && !this.packageBlocked(entry.id))) {
        const manifest = parseExtensionManifest(record.manifest)
        if (installationId !== undefined && record.id !== installationId) continue
        const tool = manifest.contributes.tools?.find(item => item.capability === capability)
        if (tool) return { record, tool, revision: this.runtimeRevision }
      }
      return null
    })
    return observed.then(async snapshot => {
      if (!snapshot) return null
      const root = this.packageRoot(snapshot.record.id)
      const rawDef = await readExtensionText(root, snapshot.tool.definition)
      const definition = parseExtensionToolDefinition(JSON.parse(rawDef.startsWith('\uFEFF') ? rawDef.slice(1) : rawDef), snapshot.tool)
      return this.exclusive(async () => {
        const record = (await this.registry.read()).installations.find(entry => entry.id === snapshot.record.id)
        if (!record?.installed || !record.enabled || this.closingExtensions.has(record.id) || this.packageBlocked(record.id)
          || snapshot.revision !== this.runtimeRevision || !sameInstallationIdentity(record, snapshot.record)) return null
        return { id: record.id, root, revision: snapshot.revision, tool: snapshot.tool, definition, legacyBrowserProfile: record.legacyBrowserProfile === true,
          ...(snapshot.tool.mcpServer && readStoredMcp(record.mcp).mcp?.declarations[snapshot.tool.mcpServer] ? { mcpServerId: pluginMcpId(record.id, snapshot.tool.mcpServer) } : {}) }
      })
    })
  }

  resolveToolContributions(capability: ExtensionToolContribution['capability'], installationId?: string) {
    const observed = this.exclusive(async () => {
      for (const record of (await this.registry.read()).installations.filter(entry => entry.installed && entry.enabled && !this.closingExtensions.has(entry.id) && !this.packageBlocked(entry.id))) {
        const manifest = parseExtensionManifest(record.manifest)
        if (installationId !== undefined && record.id !== installationId) continue
        const tools = manifest.contributes.tools?.filter(item => item.capability === capability) ?? []
        if (tools.length > 0) return { record, tools, revision: this.runtimeRevision }
      }
      return null
    })
    return observed.then(async snapshot => {
      if (!snapshot) return null
      const root = this.packageRoot(snapshot.record.id)
      const definitions = await Promise.all(
        snapshot.tools.map(async tool => {
          const rawDef = await readExtensionText(root, tool.definition)
          return {
            tool,
            definition: parseExtensionToolDefinition(JSON.parse(rawDef.startsWith('\uFEFF') ? rawDef.slice(1) : rawDef), tool),
          }
        }),
      )
      return this.exclusive(async () => {
        const record = (await this.registry.read()).installations.find(entry => entry.id === snapshot.record.id)
        if (
          !record?.installed
          || !record.enabled
          || this.closingExtensions.has(record.id)
          || this.packageBlocked(record.id)
          || snapshot.revision !== this.runtimeRevision
          || !sameInstallationIdentity(record, snapshot.record)
        ) return null
        const manifest = parseExtensionManifest(record.manifest)
        return {
          id: record.id,
          packageId: manifest.id,
          root,
          revision: snapshot.revision,
          settings: await this.projectSettings(record, manifest),
          tools: definitions,
        }
      })
    })
  }

  /** Slot discovery is independent of optional app settings and their schemas. */
  listSkillSources(preview = false): Promise<Array<Pick<InstalledExtension, 'id' | 'packageId' | 'name' | 'enabled' | 'contributes'>>> {
    return this.exclusive(async () => (await this.registry.read()).installations.filter((entry) => entry.installed).flatMap((entry) => {
      if (this.withheldBundle(entry)) return []
      try {
        const manifest = parseExtensionManifest(entry.manifest)
        return [{ id: entry.id, packageId: manifest.id, name: manifest.name, enabled: entry.enabled && !this.closingExtensions.has(entry.id) && !this.packageBlocked(entry.id), contributes: manifest.contributes }]
      } catch {
        return []
      }
    }), !preview)
  }

  /** Discovery reads only declared bytes from retained bundles, without executing any package code. */
  listSkillAssets(preview = false): Promise<{ assets: AssetInventoryEntry<SkillAsset>[]; errors: AssetInventoryError[] }> {
    return this.exclusive(async () => this.skillAssets((await this.registry.read()).installations), !preview)
  }

  private async skillAssets(installations: readonly StoredInstallation[]): Promise<{ assets: AssetInventoryEntry<SkillAsset>[]; errors: AssetInventoryError[] }> {
      const assets: AssetInventoryEntry<SkillAsset>[] = [], errors: AssetInventoryError[] = []
      for (const installation of installations.filter((entry) => entry.installed && !this.closingExtensions.has(entry.id))) {
        if (this.withheldBundle(installation) || this.packageBlocked(installation.id)) continue
        let manifest: ExtensionManifestV1
        try {
          manifest = parseExtensionManifest(installation.manifest)
        } catch (error) {
          errors.push({ scope: 'system', kind: 'skill', manifestPath: path.join(this.packagesRoot, installation.id), message: error instanceof Error ? error.message : String(error) })
          continue
        }
        const root = this.packageRoot(installation.id)
        for (const contribution of manifest.contributes.skills ?? []) {
          const manifestPath = path.join(root, ...contribution.entry.split('/'))
          const management = manifest.contributes.capabilityManagement?.find(item => item.kind === 'skill' && item.id === contribution.id)
          try {
            const body = await readExtensionText(root, contribution.entry)
            const portable = installation.manifestFormat === 'agent-plugin' ? readPortableSkill(body, contribution.id) : null
            const asset: SkillAsset = portable ? { id: contribution.id, kind: 'skill', schemaVersion: 1, source: 'imported', scope: 'global', entry: contribution.entry,
              name: contribution.displayName ?? (portable.declaredName || portable.name), description: portable.description, version: manifest.version, enabled: contribution.defaultEnabled ?? true, slots: [], tags: [],
              metadata: { body: portable.body, frontmatter: portable.fields, lifecycle: 'active', bodyFormat: 'markdown' },
            } : directSkillAssetFromMarkdown({ scope: 'profile', filePath: manifestPath, raw: body })
            assets.push({ scope: 'system', kind: 'skill', manifestPath, asset: {
              ...asset, id: `extension:${manifest.id}:${contribution.id}`, entry: contribution.entry,
              source: 'imported', enabled: installation.enabled && asset.enabled,
              slots: [...(contribution.slots ?? asset.slots ?? [])], tags: [...(contribution.tags ?? asset.tags ?? [])],
              metadata: { ...asset.metadata, readonly: true, sourceKind: 'imported', sourceLabel: manifest.name, extensionId: installation.id,
                ...(management?.presentation === 'plugin' && { pluginManagedOnly: true }), extensionPackageId: manifest.id, extensionName: manifest.name, extensionSkillId: contribution.id, extensionEnabled: installation.enabled, ...(installation.skillOrigin ? { managedSkill: true } : {}) },
            } })
          } catch (error) { errors.push({ scope: 'system', kind: 'skill', manifestPath, message: error instanceof Error ? error.message : String(error) }) }
        }
      }
      return { assets, errors }
  }

  private remoteMcpAssets(record: StoredInstallation) {
    return Object.entries(readStoredMcp(record.mcp).mcp?.declarations ?? {})
      .filter(([, declaration]) => declaration.type === 'streamable-http')
      .flatMap(([localId, declaration]) => {
        try {
          return this.mcpAssets(record, { [localId]: declaration })
        } catch {
          return []
        }
      })
  }

  private mcpAssets(
    record: StoredInstallation,
    declarations: Readonly<Record<string, PluginMcpDeclaration>>,
    execute = false,
    manifest = parseExtensionManifest(record.manifest),
    publicSettings = this.readPublicSettingsSync(record, manifest),
  ) {
    return Object.entries(declarations).map(([localId, declaration]) => {
      const asset = materializePluginMcp({
        installationId: record.id,
        packageId: manifest.id,
        name: manifest.name,
        localId,
        declaration,
        root: this.packageRoot(record.id),
        dataRoot: path.join(this.root, 'data', record.id, 'mcp'),
        enabled: record.enabled,
        version: manifest.version,
        publicSettings,
        execute,
      })
      const reserved = manifest.contributes.backgroundTasks?.flatMap(({service}) =>
        service?.server === localId ? [service.start,service.query,service.resume,service.cancel].filter(Boolean) : [])
      if (reserved?.length) asset.metadata = { ...asset.metadata, backgroundOperations: reserved }
      return manifest.contributes.tools?.some(tool => tool.capability === 'browserAutomationV1' && tool.mcpServer === localId)
        ? { ...asset, metadata: { ...asset.metadata, browserAutomationV1: { legacyProfile: record.legacyBrowserProfile === true } } } : asset
    })
  }

  listMcpAssets(preview = false): Promise<{ assets: AssetInventoryEntry<McpServerAsset>[]; errors: AssetInventoryError[] }> {
    return this.exclusive(async () => this.mcpInventory((await this.registry.read()).installations.filter(record => record.mcp !== undefined)), !preview)
  }

  private mcpInventory(installations: readonly StoredInstallation[]): { assets: AssetInventoryEntry<McpServerAsset>[]; errors: AssetInventoryError[] } {
      const assets: AssetInventoryEntry<McpServerAsset>[] = [], errors: AssetInventoryError[] = []
      for (const record of installations.filter(item => item.installed)) {
        if (this.packageBlocked(record.id)) continue
        const { mcp, unreadable } = readStoredMcp(record.mcp)
        const manifestPath = this.mcpManifestPath(record, mcp)
        if (unreadable) errors.push({ scope: 'profile', kind: 'mcp-server', manifestPath, message: MCP_STORAGE_DIAGNOSTIC.message, affectsResolution: false })
        const declarations = Object.entries(mcp?.declarations ?? {})
        let installation: { manifest: ExtensionManifestV1; settings: Record<string, ExtensionSettingValue> } | undefined
        if (declarations.length) {
          try {
            const manifest = parseExtensionManifest(record.manifest)
            installation = { manifest, settings: this.readPublicSettingsSync(record, manifest) }
          } catch (error) {
            for (let index = 0; index < declarations.length; index++) errors.push({ scope: 'profile', kind: 'mcp-server', manifestPath, message: String(error) })
          }
        }
        for (const [localId, declaration] of declarations) {
          if (!installation) break
          try {
            const rawAsset = this.mcpAssets(record, { [localId]: declaration }, false, installation.manifest, installation.settings)[0]
            const { asset } = applyHostMcpServerOverride(manifestPath, rawAsset)
            assets.push({ scope: 'profile', kind: 'mcp-server', manifestPath, asset })
          } catch (error) { errors.push({ scope: 'profile', kind: 'mcp-server', manifestPath, message: String(error) }) }
        }
        errors.push(...(record.diagnostics ?? []).filter(item => item.component.startsWith('mcp') && item.severity === 'error').map(item => ({ scope: 'profile' as const, kind: 'mcp-server' as const, manifestPath, message: item.message, affectsResolution: false as const })))
      }
      return { assets, errors }
  }

  /** Re-read committed authority for each synchronous MCP admission; inventory is never permission. */
  resolveMcpAsset(serverId: string, options: { configurationOnly?: boolean } = {}) {
    if (!serverId.startsWith('plugin:')) return null
    const registry = this.registry.readSync()
    for (const record of registry.installations) {
      const { mcp } = readStoredMcp(record.mcp)
      if (!mcp) continue
      const localId = Object.keys(mcp.declarations).find(id => pluginMcpId(record.id, id) === serverId)
      if (localId === undefined) continue
      if (this.packageBlocked(record.id) || !this.recoveryReady && hasUnrecoveredPackageUpdate(this.root, record.id)) throw new Error('mcp_plugin_recovering')
      if (!record.installed || !options.configurationOnly && (!record.enabled || this.closingExtensions.has(record.id))) throw new Error('mcp_plugin_disabled')
      if (this.pendingMcpChanges.has(serverId)) throw new Error('mcp_plugin_reconciling')
      const sourceFiles = mcp.sourceFiles ?? ['mcp.json']
      const declared = verifyAndReadStoredPackageMcpSync(this.packageRoot(record.id), sourceFiles, mcp.sourceHash)[localId]
      if (!isDeepStrictEqual(declared, mcp.declarations[localId])) throw new Error('mcp_plugin_content_changed')
      const manifest = parseExtensionManifest(record.manifest)
      const publicSettings = this.readPublicSettingsSync(record, manifest)
      const asset = this.mcpAssets(record, { [localId]: declared }, !options.configurationOnly, manifest, publicSettings)[0]
      const contentHash = createHash('sha256').update(JSON.stringify([record.id, record.contentDigest, record.generation, record.enabled, record.mcp, publicSettings])).digest('hex')
      return { asset, scope: 'profile' as const, manifestPath: this.mcpManifestPath(record, mcp), contentHash }
    }
    throw new Error('mcp_plugin_not_found')
  }

  /** Caller supplies the directory selected by the Main-owned picker. Preparation does not hold the registry lock. */
  installDirectory(sourceDirectory: string, options?: { initialEnabled?: boolean; bundledPackageId?: string; sourceIdentityOverride?: string; fallbackVersion?: string }): Promise<InstalledExtension> {
    return this.installOrUpdateDirectory(sourceDirectory, undefined, options?.initialEnabled, false, undefined, options?.bundledPackageId, options?.sourceIdentityOverride, options?.fallbackVersion)
  }

  /** Origin is issued by the Host installer, never read from package metadata. */
  installSkillPackage(directory: string, options: {
    origin: SkillPackageOrigin; contentDigest: string; enabled?: boolean; updateId?: string
    expectedGeneration?: number; signal?: AbortSignal; assertCurrent(): void; onCommitted?(installationId: string): void
  }): Promise<InstalledExtension> {
    return this.installOrUpdateDirectory(directory, options.updateId, options.enabled ?? true, false, { ...options, origin: parseSkillPackageOrigin(options.origin) })
  }

  installPluginPackage(directory: string, options: {
    origin: PluginPackageOrigin
    contentDigest: string
    enabled?: boolean
    updateId?: string
    expectedGeneration?: number
    fallbackVersion?: string
    localChanges?: ExtensionLocalChangeResolution
    onLocalBackupCreated?(backupPath: string): void
    signal?: AbortSignal
    assertCurrent(): void
    onCommitted?(id: string): void
  }): Promise<InstalledExtension> {
    return this.installOrUpdateDirectory(directory, options.updateId, options.enabled ?? true, false, { ...options, origin: undefined, pluginOrigin: parsePluginPackageOrigin(options.origin) })
  }

  setUpdatePreferences(
    extensionId: string,
    preferences: { updatePolicy?: ExtensionUpdatePolicy; devAutoReload?: boolean },
  ): Promise<InstalledExtension> {
    return this.mutate(async () => {
      const updated = await this.exclusive(async () => {
        const registry = await this.registry.read()
        const record = this.requireInstalled(registry, extensionId)
        if (preferences.updatePolicy !== undefined && !['manual', 'auto-compatible', 'pinned'].includes(preferences.updatePolicy)) {
          throw new ExtensionOperationError('unavailable', 'Invalid extension update policy.')
        }
        if (preferences.devAutoReload !== undefined) {
          if (typeof preferences.devAutoReload !== 'boolean') {
            throw new ExtensionOperationError('unavailable', 'Invalid extension devAutoReload preference.')
          }
          const hasLocalSource = isLocalDevPluginRecord(record)
          if (preferences.devAutoReload && !hasLocalSource) {
            throw new ExtensionOperationError('unavailable', '开发热重载仅适用于从本地源目录安装的独立插件。')
          }
        }
        const next: StoredInstallation = {
          ...record,
          ...(preferences.updatePolicy !== undefined ? { updatePolicy: preferences.updatePolicy } : {}),
          ...(preferences.devAutoReload !== undefined ? { devAutoReload: preferences.devAutoReload } : {}),
        }
        if (next.updatePolicy === 'manual') delete next.updatePolicy
        const projected = await this.project(next)
        const change = await this.writeRegistry({
          ...registry,
          installations: registry.installations.map(item => (item.id === next.id ? next : item)),
        })
        return { projected, change }
      })
      await this.notifyHostRuntimeChange(updated.change)
      return updated.projected
    })
  }

  inspectPluginPackage(installationId: string, signal?: AbortSignal) {
    return this.exclusive(async () => {
      const item = this.requireInstalled(await this.registry.read(), installationId)
      if (item.skillOrigin) throw new Error('plugin_installation_not_found')
      if (this.closingExtensions.has(item.id)) throw new Error('plugin_installation_changed_during_verification')
      const observed = await inspectExtensionBundle(this.packageRoot(installationId), undefined, signal)
      const installation = await this.project(item, false)
      const integrity = observed.contentDigest === item.contentDigest ? 'verified' as const : 'changed' as const
      const unavailable = integrity !== 'verified' || this.packageBlocked(item.id)
      const [skills, mcp] = unavailable ? [] : await Promise.allSettled([this.skillAssets([item]), Promise.resolve().then(() => this.mcpInventory([item]))])
      signal?.throwIfAborted()
      const current = this.requireInstalled(await this.registry.read(), installationId)
      if (!isDeepStrictEqual(current, item)) throw new Error('plugin_installation_changed_during_verification')
      return { installation, integrity, fileCount: observed.files.length, identity: { id: item.id, enabled: item.enabled, generation: item.generation, contentDigest: item.contentDigest },
        ...(!unavailable ? { mcpDeclarations: readStoredMcp(item.mcp).mcp?.declarations ?? {} } : {}),
        ...(skills?.status === 'fulfilled' ? { skills: skills.value } : {}),
        ...(mcp?.status === 'fulfilled' ? { mcp: mcp.value } : {}),
      }
    })
  }

  /** Recheck the selected record without projecting unrelated settings or data. */
  isPluginPackageIdentityCurrent(installation: Pick<StoredInstallation, 'id' | 'enabled' | 'generation' | 'contentDigest'>): boolean {
    const record = this.registry.readSync().installations.find(item => item.id === installation.id)
    return Boolean(record?.installed && !record.skillOrigin && !this.closingExtensions.has(record.id) && record.enabled === installation.enabled
      && record.generation === installation.generation && record.contentDigest === installation.contentDigest)
  }

  inspectSkillPackage(installationId: string, signal?: AbortSignal) {
    return this.exclusive(async () => {
      const record = this.requireInstalled(await this.registry.read(), installationId)
      if (!record.skillOrigin) throw new ExtensionOperationError('unsupported_contribution', 'This installation is not owned by the skill installer.')
      const observed = await inspectExtensionBundle(this.packageRoot(installationId), undefined, signal)
      return { installation: await this.project(record), origin: record.skillOrigin,
        integrity: observed.contentDigest === record.contentDigest ? 'verified' as const : 'changed' as const,
        resources: observed.files.filter(file => file.path.startsWith(`skills/${record.skillOrigin!.skillName}/`))
          .map(file => ({ ...file, path: file.path.slice(`skills/${record.skillOrigin!.skillName}/`.length) })) }
    })
  }

  async readSkillResource(installationId: string, skillId: string, resource: string, signal?: AbortSignal) {
    await this.ensureRecovered()
    signal?.throwIfAborted()
    const record = this.requireInstalled(await this.registry.read(), installationId, true)
    const manifest = parseExtensionManifest(record.manifest)
    const contribution = manifest.contributes.skills?.find(skill => skill.id === skillId)
    if (!contribution) throw new ExtensionOperationError('not_found', 'The installed skill is unavailable.')
    const relative = skillResourcePath(resource)
    const root = this.packageRoot(installationId), file = path.posix.join(path.posix.dirname(contribution.entry), relative)
    let opened: Awaited<ReturnType<typeof openExtensionFile>>
    try {
      opened = await openExtensionFile(root, file)
    } catch (error) {
      if (isMissingExtensionFile(error)) throw new ExtensionOperationError('not_found', 'The skill resource is not part of this installation.')
      throw error
    }
    try {
      const bytes = await opened.handle.readFile(), sha256 = createHash('sha256').update(bytes).digest('hex')
      signal?.throwIfAborted()
      const current = this.requireInstalled(await this.registry.read(), installationId, true)
      if (!sameInstallationIdentity(current, record)) throw new ExtensionOperationError('unavailable', 'The installed skill changed while reading resources.')
      let content: string
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); if (content.includes('\0')) throw new Error() }
      catch { throw new ExtensionOperationError('unsupported_contribution', 'This skill resource is not UTF-8 text; its original file is retained.') }
      return { path: relative, bytes: bytes.length, sha256, content }
    } finally { await opened.handle.close() }
  }

  /** User-facing inspection keeps disabled installed skills readable, without an app-frame resource grant. */
  async withSkillDocumentResource<T>(installationId: string, assetId: string, href: string, consume: (resource: { absolutePath: string; readBytes(): Promise<Buffer> }) => Promise<T>): Promise<T> {
    await this.ensureRecovered()
    const record = this.requireInstalled(await this.registry.read(), installationId)
    if (this.packageBlocked(installationId)) throw new ExtensionOperationError('unavailable', this.packageRecoveryIssues.get(installationId)!.message)
    if (this.closingExtensions.has(installationId)) throw new ExtensionOperationError('unavailable', 'This extension is closing or being updated.')
    const manifest = parseExtensionManifest(record.manifest)
    const contribution = manifest.contributes.skills?.find(skill => `extension:${manifest.id}:${skill.id}` === assetId)
    if (!contribution) throw new ExtensionOperationError('not_found', 'The installed skill is unavailable.')
    const relative = parseAssetDocumentResourceHref(href)
    const file = extensionRelativePath(path.posix.normalize(path.posix.join(path.posix.dirname(contribution.entry), relative)))
    const root = this.packageRoot(installationId)
    const canonicalRoot = await requireExtensionDirectory(root)
    let opened: Awaited<ReturnType<typeof openExtensionFile>>
    try {
      opened = await openExtensionFile(canonicalRoot, file)
    } catch (error) {
      if (isMissingExtensionFile(error)) throw new ExtensionOperationError('not_found', 'The skill resource is not part of this installation.')
      throw error
    }
    try {
      const requireCurrent = async () => {
        const current = this.requireInstalled(await this.registry.read(), installationId)
        if (this.closingExtensions.has(installationId) || !sameInstallationIdentity(current, record)) {
          throw new ExtensionOperationError('unavailable', 'The installed skill changed while reading resources.')
        }
      }
      await requireCurrent()
      const result = await consume({
        absolutePath: path.join(canonicalRoot, ...file.split('/')),
        readBytes: () => opened.handle.readFile(),
      })
      await requireCurrent()
      return result
    } finally { await opened.handle.close() }
  }

  updateDirectory(extensionId: string, sourceDirectory: string, options?: { onlyIfChanged?: boolean; bundledPackageId?: string }): Promise<InstalledExtension> {
    return this.installOrUpdateDirectory(sourceDirectory, extensionId, undefined, options?.onlyIfChanged, undefined, options?.bundledPackageId)
  }

  /** Safely read a package README (when `docId` omitted) or declared `contributes.docs` Markdown chapter. */
  async readExtensionDoc(
    extensionId: string,
    options?: { docId?: string; locale?: string },
  ): Promise<{ title: string; content: string; path: string } | null> {
    await this.ensureRecovered()
    const record = this.requireInstalled(await this.registry.read(), extensionId, true)
    const manifest = parseExtensionManifest(record.manifest)
    const root = this.packageRoot(extensionId)
    const locale = options?.locale?.trim() || undefined
    const baseLang = locale ? locale.split('-')[0] : undefined

    const readUtf8Markdown = async (relativePath: string): Promise<string | null> => {
      try {
        const opened = await openExtensionFile(root, relativePath)
        try {
          const bytes = await opened.handle.readFile()
          const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          if (decoded.includes('\0')) return null
          return decoded
        } finally {
          await opened.handle.close()
        }
      } catch {
        return null
      }
    }

    if (!options?.docId) {
      const candidates: string[] = []
      if (locale) candidates.push(`README.${locale}.md`, `readme.${locale}.md`)
      if (baseLang && baseLang !== locale) candidates.push(`README.${baseLang}.md`, `readme.${baseLang}.md`)
      candidates.push('README.md', 'readme.md')
      for (const candidate of candidates) {
        const content = await readUtf8Markdown(candidate)
        if (content !== null) {
          const heading = /^#\s+(.+)$/mu.exec(content)?.[1]?.trim()
          return { title: heading || manifest.name, content, path: candidate }
        }
      }
      return null
    }

    const doc = manifest.contributes.docs?.find(item => item.id === options.docId)
    if (!doc) return null
    const localePath = (locale && doc.locales?.[locale])
      || (baseLang && doc.locales?.[baseLang])
      || doc.path
    const content = (await readUtf8Markdown(localePath))
      ?? (localePath !== doc.path ? await readUtf8Markdown(doc.path) : null)
    if (content === null) return null
    const localizedTitle = (locale && manifest.i18n?.[locale]?.[`docs.${doc.id}.title`])
      || (baseLang && manifest.i18n?.[baseLang]?.[`docs.${doc.id}.title`])
      || doc.title
    return { title: localizedTitle, content, path: localePath }
  }

  /** Project enabled plugins' declared `contributes.docs` into read-only Host manual chapters. */
  async listEnabledExtensionManualDocs(locale?: string): Promise<ManualArticle[]> {
    const snapshot = await this.list()
    const articles: ManualArticle[] = []
    const plain = (line: string) => line.replace(/!?\[([^\]]*)\]\([^)]+\)/gu, '$1').replace(/[`*]/gu, '').replace(/(?<!\w)_([^_]+)_(?!\w)/gu, '$1').replace(/^\s*[#>|-]+\s*/u, '').trim()
    for (const ext of snapshot.extensions) {
      if (!ext.enabled || !ext.contributes.docs?.length) continue
      for (const doc of ext.contributes.docs) {
        try {
          const loaded = await this.readExtensionDoc(ext.id, { docId: doc.id, locale })
          if (!loaded) continue
          const headings: { level: number; title: string }[] = []
          let fence = ''
          const lines = loaded.content.split(/\r?\n/u)
          for (const line of lines) {
            const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
            if (marker && !fence) { fence = marker; continue }
            if (fence) { if (marker?.startsWith(fence) && line.trim() === marker) fence = ''; continue }
            const heading = /^ {0,3}(#{2,3})\s+(.+?)\s*#*$/u.exec(line)
            if (heading) headings.push({ level: heading[1].length, title: plain(heading[2]) })
          }
          const virtualPath = `extensions/${ext.packageId}/${doc.id}.md`
          articles.push({
            path: virtualPath,
            address: formatHongbaoshuAddress({ kind: 'help', path: virtualPath }),
            title: loaded.title,
            headings,
            searchText: lines.map(plain).filter(Boolean).join(' '),
          })
        } catch {
          // Fault-isolated per doc chapter.
        }
      }
    }
    return articles
  }

  async readExtensionManualDoc(
    packageId: string,
    docId: string,
    locale?: string,
  ): Promise<{ path: string; title: string; content: string }> {
    const snapshot = await this.list()
    const target = snapshot.extensions.find(ext => ext.enabled && ext.packageId === packageId)
    if (!target) throw new Error('manual_not_found')
    const loaded = await this.readExtensionDoc(target.id, { docId, locale })
    if (!loaded) throw new Error('manual_not_found')
    const virtualPath = `extensions/${packageId}/${docId}.md`
    return {
      path: formatHongbaoshuAddress({ kind: 'help', path: virtualPath }),
      title: loaded.title,
      content: loaded.content,
    }
  }

  /** An explicit installation-management action binds retained data; package name alone never does. */
  associateSourceDirectory(extensionId: string, sourceDirectory: string): Promise<ExtensionsSnapshot> {
    return this.mutate(async () => {
      const source = await this.requireSourceDirectory(sourceDirectory)
      const observed = await this.exclusive(() => this.registry.read())
      const record = observed.installations.find(entry => entry.id === extensionId)
      if (!record) throw new ExtensionOperationError('not_found', 'The retained installation was not found.')
      if (record.sourceDirectory || record.skillOrigin || record.pluginOrigin) throw new ExtensionOperationError('unavailable', 'This installation already has a source. Source reassociation is only available for older unbound records.')
      await ensureExtensionDirectory(this.packagesRoot)
      const candidate = path.join(this.packagesRoot, `.candidate-${randomUUID()}`)
      try {
        const files = await copyExtensionBundle(source, candidate), loaded = await readExtensionPackage(candidate, files, { fallbackName: path.basename(source) })
        if (loaded.manifest.id !== parseExtensionManifest(record.manifest).id) throw new ExtensionOperationError('invalid_manifest', 'The selected package name does not match this retained installation.')
        const result = await this.exclusive(async () => {
          const registry = await this.registry.read()
          const current = registry.installations.find(entry => entry.id === extensionId)
          if (!sameInstallationIdentity(current, record) || Boolean(current?.sourceDirectory || current?.skillOrigin || current?.pluginOrigin)) {
            throw new ExtensionOperationError('unavailable', 'Installation state changed while inspecting the source. Please retry.')
          }
          const next = { ...registry, installations: registry.installations.map(entry => entry.id === extensionId ? { ...entry, sourceDirectory: source } : entry) }
          const change = await this.writeRegistry(next)
          return { snapshot: await this.snapshot(next), change }
        })
        await this.notifyHostRuntimeChange(result.change)
        return result.snapshot
      } finally {
        await removeExtensionPackageDirectory(this.packagesRoot, candidate)
        if (this.pendingMcpChanges.size > 0) {
          await this.flushPendingMcpChanges()
        }
      }
    })
  }

  private async requireSourceDirectory(sourceDirectory: string): Promise<string> {
    const source = path.resolve(sourceDirectory)
    if (isInsideExtensionDirectory(source, this.root) || isInsideExtensionDirectory(this.root, source)) {
      throw new ExtensionOperationError('invalid_package_path', 'Choose an extension bundle outside HBS installation storage.')
    }
    await requireExtensionDirectory(source)
    return fs.realpath(source)
  }

  private installOrUpdateDirectory(sourceDirectory: string, updateId?: string, initialEnabled = true, onlyIfChanged = false, packageOptions?: {
    origin?: SkillPackageOrigin
    pluginOrigin?: PluginPackageOrigin
    contentDigest: string
    expectedGeneration?: number
    fallbackVersion?: string
    localChanges?: ExtensionLocalChangeResolution
    onLocalBackupCreated?(backupPath: string): void
    signal?: AbortSignal
    assertCurrent(): void
    onCommitted?(installationId: string): void
  }, bundledPackageId?: string, sourceIdentityOverride?: string, fallbackVersion?: string): Promise<InstalledExtension> {
    return this.mutate(async () => {
      packageOptions?.assertCurrent()
      const sourceIdentity = await this.requireSourceDirectory(sourceDirectory)
      const recordedSource = sourceIdentityOverride ?? sourceIdentity
      const observed = await this.exclusive(() => this.registry.read())
      await ensureExtensionDirectory(this.packagesRoot)
      const candidate = path.join(this.packagesRoot, `.candidate-${randomUUID()}`)
      let destination: string | undefined, committed = false, moved = false, stopped = false, recoveryFailed = false
      try {
        const bundleDiagnostics: ExtensionDiagnostic[] = []
        const files = await copyExtensionBundle(sourceIdentity, candidate, packageOptions?.signal, undefined, bundleDiagnostics)
        const managedSource = (packageOptions?.origin ?? packageOptions?.pluginOrigin)?.source
        const fallbackName = managedSource ? deriveFallbackPluginNameFromSource(managedSource) : path.basename(recordedSource)
        const effectiveFallbackVersion = packageOptions?.fallbackVersion ?? fallbackVersion
        const loaded = await readExtensionPackage(candidate, files, {
          fallbackName,
          ...(effectiveFallbackVersion ? { fallbackVersion: effectiveFallbackVersion } : {}),
        })
        if (bundleDiagnostics.length > 0) loaded.diagnostics.unshift(...bundleDiagnostics)
        let manifest = loaded.manifest
        const diagnostics = loaded.diagnostics
        if (manifest.minHostVersion) {
          const currentHost = this.getHostVersion()
          const cmp = compareExtensionSemver(currentHost, manifest.minHostVersion)
          if (cmp !== null && cmp < 0) {
            throw new ExtensionOperationError(
              'unsupported_manifest_version',
              `该插件需要鸿宝书 v${manifest.minHostVersion} 或更高版本（当前宿主版本 v${currentHost}），现有插件与数据已保留。`,
            )
          }
        }
        if (bundledPackageId !== undefined) {
          const choices = readUninstallChoices(observed)
          if (manifest.id !== bundledPackageId || choices.packageIds.has(bundledPackageId) || !updateId && !choices.complete) {
            throw new ExtensionOperationError('unavailable', 'Bundled package identity or uninstall intent changed during reconciliation.')
          }
        }
        if (packageOptions?.origin && (loaded.format !== 'agent-plugin' || diagnostics.some(item => item.severity === 'error')
          || manifest.contributes.skills?.length !== 1 || manifest.contributes.skills[0].id !== packageOptions.origin.skillName
          || files.includes('mcp.json') || files.includes('.mcp.json') || files.includes('mcp_config.json') || manifest.contributes.apps.length || manifest.contributes.actions.length
          || manifest.contributes.capabilityProviders?.length || manifest.contributes.consumesCapabilities?.length
          || manifest.contributes.tools?.length || manifest.contributes.hostRuntime || manifest.contributes.slashCommands?.length
          || manifest.contributes.agents?.length || manifest.contributes.sessionProfiles?.length || manifest.contributes.promptModules?.length || manifest.contributes.workspaceSlots?.some(slot => slot.sessionProfile)
          || manifest.contributes.regexRulePacks?.length || manifest.contributes.providerAdapters?.length || manifest.contributes.hooks?.length)) throw new ExtensionOperationError('invalid_manifest', 'A managed skill package must contain only the selected skill.')
        const previous = observed.installations.find(entry => parseExtensionManifest(entry.manifest).id === manifest.id)
        assertInstallationIdentityAvailable(observed, manifest.id, updateId)
        if (previous && this.packageRecoveryIssues.has(previous.id)) {
          await this.exclusive(async () => {
            await this.recoverPackages(await this.registry.read())
          })
          const issue = this.packageRecoveryIssues.get(previous.id)
          if (issue) throw new ExtensionOperationError('unavailable', issue.message)
        }
        if (updateId && (!previous?.installed || previous.id !== updateId)) throw new ExtensionOperationError('invalid_manifest', 'The selected package does not match the installation being updated.')
        if (!updateId && previous?.installed) throw new ExtensionOperationError('already_installed', 'This extension is already installed. Use Update package to replace it while retaining its settings and data.')
        if (previous?.skillOrigin || packageOptions?.origin) {
          if (previous && (!packageOptions?.origin || previous.skillOrigin?.identity !== packageOptions.origin.identity
            || previous.skillOrigin.skillName !== packageOptions.origin.skillName)) throw new ExtensionOperationError('invalid_manifest', 'The retained installation belongs to another skill source.')
        } else if (previous?.pluginOrigin || packageOptions?.pluginOrigin) {
          if (previous?.pluginOrigin ? packageOptions?.pluginOrigin ? previous.pluginOrigin.identity !== packageOptions.pluginOrigin.identity
            : previous.pluginOrigin.source.kind !== 'local' || !sameExtensionPath(previous.pluginOrigin.source.path, sourceIdentity)
            : previous && (packageOptions!.pluginOrigin!.source.kind !== 'local' || !previous.sourceDirectory || !sameExtensionPath(previous.sourceDirectory, packageOptions!.pluginOrigin!.source.path))) {
            throw new ExtensionOperationError('invalid_manifest', 'The retained installation belongs to another plugin source.')
          }
        } else if (previous && !previous.sourceDirectory) {
          throw new ExtensionOperationError('storage_incompatible', 'This older retained installation has no source identity. Its data is preserved; source reassociation is required before reinstalling this package name.')
        }
        // AppImage remounts its resources on each launch. Only the host's
        // bundled updater can match an existing bundled installation by ID.
        const sameBundle = updateId !== undefined && bundledPackageId !== undefined && previous?.bundledPackageId === bundledPackageId
        if (!packageOptions && !sameBundle && previous?.sourceDirectory && !sameExtensionPath(previous.sourceDirectory, recordedSource)) {
          throw new ExtensionOperationError('invalid_manifest', 'A retained installation with this package name belongs to another source. Its data and permissions cannot be inherited by this directory.')
        }
        const allowModifiedLocal = packageOptions?.localChanges === 'overwrite' || packageOptions?.localChanges === 'backup-and-overwrite'
        if (packageOptions && updateId) {
          if (packageOptions.expectedGeneration !== previous?.generation) {
            throw new ExtensionOperationError('unavailable', 'The plugin changed after review; existing files are preserved.')
          }
          const observedDigest = (await inspectExtensionBundle(this.packageRoot(updateId), undefined, packageOptions.signal)).contentDigest
          if (observedDigest !== previous?.contentDigest && !allowModifiedLocal) {
            throw new ExtensionOperationError('unavailable', 'The plugin changed after review; existing files are preserved.')
          }
        }
        const occupiedSlots = new Set(skillSlotsOf([]).map(slot => slot.id))
        const occupiedWorkspaceSlots = new Set(BUILTIN_WORKSPACE_SLOTS.map(slot => slot.id))
        for (const item of observed.installations.filter(entry => entry.installed && entry.id !== updateId)) {
          const itemContributes = parseExtensionManifest(item.manifest).contributes
          for (const slot of itemContributes.skillSlots ?? []) occupiedSlots.add(slot.id)
          for (const slot of itemContributes.workspaceSlots ?? []) occupiedWorkspaceSlots.add(slot.id)
        }
        const skillSlots = (manifest.contributes.skillSlots ?? []).filter(slot => {
          if (!occupiedSlots.has(slot.id)) return true
          if (loaded.format === 'hbs-v1') throw new ExtensionOperationError('invalid_manifest', 'A skill slot id is already registered by another installed owner.')
          diagnostics.push({ component: `skillSlots:${slot.id}`, severity: 'error', code: 'invalid_manifest', message: 'This skill slot is already registered by another owner.' })
          return false
        })
        const workspaceSlots = manifest.contributes.workspaceSlots?.filter(slot => {
          if (!occupiedWorkspaceSlots.has(slot.id)) return true
          if (loaded.format === 'hbs-v1') throw new ExtensionOperationError('invalid_manifest', 'A workspace slot id is already registered by another installed owner.')
          diagnostics.push({ component: `workspaceSlots:${slot.id}`, severity: 'error', code: 'invalid_manifest', message: 'This workspace slot is already registered by another owner.' })
          return false
        })
        manifest = { ...manifest, contributes: { ...manifest.contributes, skillSlots, ...(workspaceSlots !== undefined ? { workspaceSlots } : {}) } }
        const id = previous?.id ?? randomUUID()
        destination = this.packageRoot(id)
        // No active registry entry owns this destination (checked above). A crash after
        // moving prepared code but before registry commit may leave only these disposable bytes.
        // Settings and business data live outside packagesRoot and are never part of cleanup.
        if (!updateId) await removeExtensionPackageDirectory(this.packagesRoot, destination)
        if (manifest.contributes.hostRuntime) throw new ExtensionOperationError('unsupported_contribution', 'This legacy package executes code in Main. Install a package using public Host capabilities instead.')
        const tools: ExtensionToolContribution[] = []
        for (const contribution of manifest.contributes.tools ?? []) {
          try {
            const rawToolDef = await readExtensionText(candidate, contribution.definition)
            parseExtensionToolDefinition(JSON.parse(rawToolDef.startsWith('\uFEFF') ? rawToolDef.slice(1) : rawToolDef), contribution)
            tools.push(contribution)
          } catch (error) {
            if (loaded.format === 'hbs-v1') throw error
            diagnostics.push({ component: `tools:${contribution.id}`, severity: 'error', code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest', message: error instanceof Error ? error.message : String(error) })
          }
        }
        manifest = { ...manifest, contributes: { ...manifest.contributes, tools } }
        const apps: ExtensionAppContribution[] = []
        for (const app of manifest.contributes.apps) {
          if (app.hostSurface === 'chat') {
            apps.push(app)
            continue
          }
          if (!app.entry) continue
          try { const opened = await openExtensionFile(candidate, app.entry); await opened.handle.close(); apps.push(app) }
          catch (error) {
            if (loaded.format === 'hbs-v1') throw error
            diagnostics.push({
              component: `apps:${app.id}`,
              severity: 'error',
              code: isMissingExtensionFile(error) ? 'not_found' : error instanceof ExtensionOperationError ? error.code : 'invalid_package_path',
              message: isMissingExtensionFile(error) ? `App entry ${app.entry} was not found.` : (error instanceof Error ? error.message : String(error)),
            })
          }
        }
        const capabilityResources = await inspectExtensionCapabilityResources(candidate, files, manifest.contributes.skills?.map(skill => skill.entry))
        const publicApps = apps.filter(app => {
          if (app.hostSurface === 'chat') return true
          if (app.entry && !isProtectedExtensionResource(capabilityResources.protectedResources, app.entry)) return true
          if (loaded.format === 'hbs-v1') throw new ExtensionOperationError('invalid_package_path', 'An app entry cannot expose Host plugin or capability resources.')
          diagnostics.push({ component: `apps:${app.id}`, severity: 'error', code: 'invalid_package_path', message: 'An app entry cannot expose Host plugin or capability resources.' })
          return false
        })
        const publicAppIds = new Set(publicApps.map(app => app.id))
        const publicHostChatAppIds = new Set(publicApps.filter(app => app.hostSurface === 'chat').map(app => app.id))
        manifest = { ...manifest, contributes: { ...manifest.contributes, apps: publicApps,
          ...surfaceContributionsForApps(manifest.contributes, publicAppIds, diagnostics, publicHostChatAppIds),
          ...(manifest.contributes.slashCommands ? { slashCommands: availableSlashCommands(manifest.contributes.slashCommands, publicApps, diagnostics) } : {}) } }
        if (manifest.contributes.promptModules?.length) {
          const promptModules = await validatePackagePromptModules(candidate, manifest.contributes.promptModules, diagnostics)
          manifest = { ...manifest, contributes: { ...manifest.contributes, promptModules } }
        }
        if (manifest.contributes.docs?.length) {
          const validDocs: ExtensionDocContribution[] = []
          for (const doc of manifest.contributes.docs) {
            try {
              const opened = await openExtensionFile(candidate, doc.path)
              await opened.handle.close()
              if (doc.locales) {
                for (const locPath of Object.values(doc.locales)) {
                  const locOpened = await openExtensionFile(candidate, locPath)
                  await locOpened.handle.close()
                }
              }
              validDocs.push(doc)
            } catch (error) {
              if (loaded.format === 'hbs-v1') throw error
              diagnostics.push({
                component: `docs:${doc.id}`,
                severity: 'error',
                code: isMissingExtensionFile(error) ? 'not_found' : error instanceof ExtensionOperationError ? error.code : 'invalid_package_path',
                message: isMissingExtensionFile(error) ? `Doc file ${doc.path} was not found.` : (error instanceof Error ? error.message : String(error)),
              })
            }
          }
          manifest = { ...manifest, contributes: { ...manifest.contributes, docs: validDocs } }
        }
        for (const field of ['icon', 'iconDark'] as const) {
          const declaredIcon = manifest[field]
          if (declaredIcon === undefined) continue
          let iconAvailable = false
          try { const opened = await openExtensionFile(candidate, declaredIcon); await opened.handle.close(); iconAvailable = true }
          catch (error) {
            if (loaded.format === 'hbs-v1') throw error
            diagnostics.push({
              component: field,
              severity: 'warning',
              code: isMissingExtensionFile(error) ? 'not_found' : error instanceof ExtensionOperationError ? error.code : 'invalid_package_path',
              message: isMissingExtensionFile(error) ? `Icon ${declaredIcon} was not found.` : (error instanceof Error ? error.message : String(error)),
            })
          }
          if (iconAvailable && isProtectedExtensionResource(capabilityResources.protectedResources, declaredIcon)) {
            if (loaded.format === 'hbs-v1') throw new ExtensionOperationError('invalid_package_path', 'An extension icon cannot expose Host plugin or capability resources.')
            diagnostics.push({ component: field, severity: 'error', code: 'invalid_package_path', message: 'An extension icon cannot expose Host plugin or capability resources.' })
            iconAvailable = false
          }
          if (!iconAvailable) {
            const { [field]: _omittedIcon, ...restManifest } = manifest
            manifest = restManifest
          }
        }
        for (const skill of manifest.contributes.skills ?? []) { const opened = await openExtensionFile(candidate, skill.entry); await opened.handle.close() }
        let mcp: StoredMcp | undefined
        if (loaded.format === 'agent-plugin') {
          const resolvedMcp = await readPackageMcpDeclarations({
            root: candidate,
            files,
            sourceManifest: loaded.sourceManifest,
            primaryManifestPath: loaded.primaryManifestPath,
            siblingManifests: loaded.siblingManifests,
            diagnostics,
          })
          if (resolvedMcp) {
            mcp = {
              declarations: resolvedMcp.declarations,
              sourceHash: resolvedMcp.sourceHash,
              ...(resolvedMcp.sourceFiles.length === 1 && resolvedMcp.sourceFiles[0] === 'mcp.json' ? {} : { sourceFiles: resolvedMcp.sourceFiles }),
            }
          }
        }
        for (const engine of manifest.contributes.inferenceEngines ?? []) {
          readEngine(manifest.id, manifest.version, engine, file => readExtensionTextSync(candidate, file))
        }
        for (const provider of manifest.contributes.modalityProviders ?? []) {
          if (!mcp?.declarations[provider.mcpServer]) diagnostics.push({ component: 'modalityProviders:' + provider.id, severity: 'error', code: 'not_found', message: 'The referenced package MCP component is unavailable.' })
        }
        for (const contribution of manifest.contributes.tools ?? []) {
          if (contribution.mcpServer && !mcp?.declarations[contribution.mcpServer]) diagnostics.push({ component: `tools:${contribution.id}:mcpServer`, severity: 'error', code: 'not_found', message: 'The referenced package MCP component is unavailable; the Host browser tool remains available.' })
        }
        const profiles = manifest.contributes.sessionProfiles ?? []
        const declarations: Array<{ component: string; profile: HbsWorkspaceSessionProfile }> = profiles.map(profile => ({ component: `sessionProfiles:${profile.id}`, profile }))
        for (const slot of manifest.contributes.workspaceSlots ?? []) {
          const component = `workspaceSlots:${slot.id}.sessionProfile`
          if (typeof slot.sessionProfile === 'string') {
            if (!profiles.some(profile => profile.id === slot.sessionProfile)) diagnostics.push({ component, severity: 'warning', code: 'not_found', message: `Unknown session profile: ${slot.sessionProfile}` })
          } else if (slot.sessionProfile) declarations.push({ component, profile: slot.sessionProfile })
        }
        for (const app of manifest.contributes.apps) {
          if (app.hostSurface !== 'chat') continue
          if (app.sessionProfile && !profiles.some(profile => profile.id === app.sessionProfile)) {
            diagnostics.push({ component: `apps:${app.id}.sessionProfile`, severity: 'warning', code: 'not_found', message: `Unknown session profile: ${app.sessionProfile}` })
          }
          if (app.workspaceSlot && !(manifest.contributes.workspaceSlots ?? []).some(slot => slot.id === app.workspaceSlot)) {
            diagnostics.push({ component: `apps:${app.id}.workspaceSlot`, severity: 'warning', code: 'not_found', message: `Unknown workspace slot: ${app.workspaceSlot}` })
          }
        }
        for (const { profile, component } of declarations) {
          for (const [key, refs] of [['promptModules', profile.promptModules], ['mcpServers', profile.mcpServers], ['skills', profile.skills],
            ['compaction.promptModule', profile.compaction?.promptModule ? [profile.compaction.promptModule] : []]] as const) {
            for (const ref of refs ?? []) {
              const owned = key === 'skills' ? manifest.contributes.skills?.some(skill => skill.id === ref) : key === 'mcpServers' ? Object.hasOwn(mcp?.declarations ?? {}, ref) : manifest.contributes.promptModules?.some(module => module.id === ref)
              if (!owned) diagnostics.push({ component: `${component}.${key}`, severity: 'warning', code: 'not_found', message: `Package component not found: ${ref}` })
            }
          }
        }
        if (declarations.some(({ profile }) => profile.skills)) {
          const owned = new Set(manifest.contributes.skills?.map(skill => skill.id))
          const localSkills = <T extends HbsWorkspaceSessionProfile>(profile: T): T => profile.skills
            ? { ...profile, skills: profile.skills.filter(id => owned.has(id)) } : profile
          const { sessionProfiles, workspaceSlots } = manifest.contributes
          manifest = { ...manifest, contributes: { ...manifest.contributes,
            ...(sessionProfiles && { sessionProfiles: sessionProfiles.map(localSkills) }),
            ...(workspaceSlots && { workspaceSlots: workspaceSlots.map(slot => typeof slot.sessionProfile === 'object'
              ? { ...slot, sessionProfile: localSkills(slot.sessionProfile) } : slot) }),
          } }
        }
        if (bundledPackageId === undefined) {
          for (const app of manifest.contributes.apps) {
            for (const req of app.requirements ?? []) {
              if ((req.capability === 'browserV1' || req.capability === 'terminalV1') && req.scope === 'workbench') {
                diagnostics.push({
                  component: `apps:${app.id}`,
                  severity: 'warning',
                  code: 'workbench_scope_restricted',
                  message: `Workbench-wide scope for ${req.capability} is reserved for bundled Host packages; restricted to workspace scope.`,
                })
              }
            }
          }
        }
        const inspected = await inspectExtensionBundle(candidate, files, packageOptions?.signal)
        if (packageOptions && inspected.contentDigest !== packageOptions.contentDigest) throw new ExtensionOperationError('unavailable', 'The prepared package changed after approval.')
        const record: StoredInstallation = { ...(previous ?? {}), id, installed: true, enabled: previous?.enabled ?? initialEnabled,
          trustedCommandHooks: undefined,
          installedAt: updateId ? previous!.installedAt : new Date().toISOString(), manifest: loaded.format === 'agent-plugin' ? { ...manifest, contributes: { ...manifest.contributes,
            // requirements rebuild these grants when read; do not persist a second capability declaration.
            apps: manifest.contributes.apps.map(({fileLeaseRequirement, serviceRequirements, capabilities: _derivedGrants, ...app}) => ({ ...app,
              ...((fileLeaseRequirement || serviceRequirements?.length) && { requirements: [...app.requirements ?? [], ...serviceRequirements ?? [], ...(fileLeaseRequirement ? [fileLeaseRequirement] : [])] }),
            })),
          } } : loaded.retainedManifest,
          manifestFormat: loaded.format, sourceManifest: loaded.sourceManifest, sourceManifestDigest: loaded.sourceManifestDigest,
          surfaceProjectionVersion: 4,
          sourceDirectory: packageOptions ? managedSource?.kind === 'local' ? managedSource.path : undefined : recordedSource,
          ...(!previous && packageOptions?.pluginOrigin && managedSource?.kind !== 'local' ? { updatePolicy: 'auto-compatible' as const } : {}),
          ...(packageOptions?.origin ? { skillOrigin: packageOptions.origin } : {}),
          ...(packageOptions?.pluginOrigin ? { pluginOrigin: packageOptions.pluginOrigin } : {}), contentDigest: inspected.contentDigest, generation: (previous?.generation ?? 0) + 1,
          ...((previous?.legacyBrowserProfile === true || previous && parseExtensionManifest(previous.manifest).contributes.hostRuntime?.api === 'hbs.browser-control.v1') ? { legacyBrowserProfile: true } : {}),
          ...(bundledPackageId !== undefined ? { bundledPackageId } : {}),
          diagnostics,
          mcp,
          bundledCapabilities: {
            ...(loaded.format === 'agent-plugin' ? {
                skills: (manifest.contributes.skills?.length ?? 0) > 0,
                mcp: Object.keys(mcp?.declarations ?? {}).length > 0,
              } : capabilityResources.bundledCapabilities),
            commands: Boolean(manifest.contributes.slashCommands?.length),
            agents: Boolean(manifest.contributes.agents?.length),
          },
        }
        if (this.blockedByMarketplace(record, false)) throw new ExtensionOperationError('unavailable', '插件市场已暂停该来源的安装或更新。')
        record.lineage = updateId ? installationLineage(previous!) : randomUUID()
        record.executionDigest = executionDigest(record, inspected.files)
        delete record.compatiblePredecessor
        if (updateId && previous?.generation && previous.contentDigest && previous.enabled) {
          // The first update may precede task-store startup on an older profile.
          let prior = previous.executionDigest
          if (!prior) {
            const observed = await inspectExtensionBundle(this.packageRoot(updateId), undefined, packageOptions?.signal)
            if (observed.contentDigest === previous.contentDigest) prior = executionDigest(previous, observed.files)
          }
          if (prior === record.executionDigest) {
            record.compatiblePredecessor = { generation: previous.generation, contentDigest: previous.contentDigest }
          }
        }
        // Startup reconciliation uses the same validated candidate as an explicit update,
        // but matching content must not retire live views or advance the installation generation.
        if (updateId && onlyIfChanged && previous!.contentDigest === record.contentDigest
          && parseExtensionManifest(previous!.manifest).version === manifest.version) {
          if (bundledPackageId !== undefined && record.contentDigest) this.bundledWorkbenchSources.set(bundledPackageId, { digest: record.contentDigest, directory: sourceIdentity })
          if (bundledPackageId === 'hbs.browser') this.bundledBrowserDigest = record.contentDigest
          return this.project(previous!)
        }
        const assertTargetInstallationCurrent = (registry: InstallationRegistry) => {
          assertInstallationIdentityAvailable(registry, manifest.id, updateId)
          if (bundledPackageId !== undefined) {
            const choices = readUninstallChoices(registry)
            if (choices.packageIds.has(bundledPackageId) || !updateId && !choices.complete) {
              throw new ExtensionOperationError('unavailable', 'Bundled package identity or uninstall intent changed during reconciliation.')
            }
          }
          const currentTarget = registry.installations.find(entry => (updateId !== undefined && entry.id === updateId) || parseExtensionManifest(entry.manifest).id === manifest.id)
          if (!previous && currentTarget?.installed) {
            throw new ExtensionOperationError('already_installed', 'This extension is already installed. Use Update package to replace it while retaining its settings and data.')
          }
          if (!sameInstallationIdentity(currentTarget, previous)) {
            throw new ExtensionOperationError('unavailable', 'Installation state changed while preparing this package. Please retry.')
          }
        }
        if (updateId) {
          packageOptions?.assertCurrent()
          await this.settleExtensionDocuments(updateId)
          stopped = true
          for (const localId of Object.keys(readStoredMcp(previous!.mcp).mcp?.declarations ?? {})) this.pendingMcpChanges.add(pluginMcpId(updateId, localId))
          await this.publishRuntimeSnapshot(observed, updateId)
          this.revokeResources(updateId)
          this.revokeIconGrant(updateId)
          await this.exclusive(async () => {
            assertTargetInstallationCurrent(await this.registry.read())
          })
          packageOptions?.assertCurrent()
          const observedBeforeSwap = packageOptions
            ? (await inspectExtensionBundle(this.packageRoot(updateId), undefined, packageOptions.signal)).contentDigest
            : undefined
          if (packageOptions && observedBeforeSwap !== previous!.contentDigest) {
            if (!allowModifiedLocal) {
              throw new ExtensionOperationError('unavailable', 'Installed files changed while preparing the update; the old package is retained.')
            }
            if (packageOptions.localChanges === 'backup-and-overwrite') {
              const backupsRoot = path.join(this.root, 'local-backups')
              await ensureExtensionDirectory(backupsRoot)
              const safePkg = manifest.id.replace(/[^a-zA-Z0-9._-]+/gu, '-')
              const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
              const backupDir = path.join(backupsRoot, `${safePkg}-${stamp}-${updateId.slice(0, 8)}`)
              await copyExtensionBundle(this.packageRoot(updateId), backupDir, packageOptions.signal)
              packageOptions.onLocalBackupCreated?.(backupDir)
            }
          }
          await switchExtensionPackage(this.root, updateId, candidate, previous!, record)
          moved = true
        }
        const result = await this.exclusive(async () => {
          const registry = await this.registry.read()
          assertTargetInstallationCurrent(registry)
          const projected = await this.project(record, true, !updateId ? candidate : undefined)
          packageOptions?.assertCurrent()
          if (!updateId) {
            await renameExtensionPath(candidate, destination!)
            moved = true
          }
          packageOptions?.assertCurrent()
          const installations = previous ? registry.installations.map(entry => entry.id === id ? record : entry) : [...registry.installations, record]
          const change = await this.writeRegistry({ ...registry, installations }, { assertCurrent: () => {
            packageOptions?.assertCurrent()
            if (this.blockedByMarketplace(record, false)) throw new ExtensionOperationError('unavailable', '插件市场已暂停该来源的安装或更新。')
          } })
          committed = true
          if (bundledPackageId !== undefined && record.contentDigest) this.bundledWorkbenchSources.set(bundledPackageId, { digest: record.contentDigest, directory: sourceIdentity })
          if (bundledPackageId === 'hbs.browser') this.bundledBrowserDigest = record.contentDigest
          packageOptions?.onCommitted?.(id)
          return { projected, change }
        })
        if (updateId) {
          // The committed candidate can now run; activation failure never restores old code over new data.
          this.closingExtensions.delete(updateId)
          await this.recoverPackageUpdate(updateId)
          this.notifyInstallationsChanged()
          await this.publishRuntimeSnapshot(await this.exclusive(() => this.registry.read()), updateId)
          return this.project(record)
        }
        await this.notifyHostRuntimeChange(result.change)
        return result.projected
      } catch (error) {
        if (updateId && committed) throw new ExtensionOperationError('unavailable', `Package content was updated, but its runtime is not ready: ${error instanceof Error ? error.message : String(error)}. Settings and user data have been retained.`)
        if (updateId && stopped && !committed) {
          try { await this.recoverPackageUpdate(updateId) }
          catch (recoveryError) {
            recoveryFailed = true
            throw new AggregateError([error, recoveryError], 'The update could not finish restoring the previous package. New calls remain stopped; recovery materials and user data are retained.')
          }
          this.revokeResources(updateId)
          this.closingExtensions.delete(updateId)
          const restored = await this.exclusive(async () => {
            const registry = await this.registry.read()
            const next = { ...registry, installations: registry.installations.map(entry => entry.id === updateId ? { ...entry, generation: (entry.generation ?? 0) + 1 } : entry) }
            await this.writeRegistry(next)
            return next
          })
          await this.publishRuntimeSnapshot(restored, updateId)
        }
        throw error
      } finally {
        if (!recoveryFailed) await removeExtensionPackageDirectory(this.packagesRoot, candidate)
        if (!updateId && !committed && moved && destination) await removeExtensionPackageDirectory(this.packagesRoot, destination)
        if (updateId && !recoveryFailed) this.closingExtensions.delete(updateId)
        if (!recoveryFailed && this.pendingMcpChanges.size > 0) {
          await this.flushPendingMcpChanges()
        }
        if (updateId && committed && !recoveryFailed) {
          // The registry commit ran with the previous instance still closing.
          for (const listener of this.installationListeners) {
            try { listener() } catch (error) { console.error('[Extensions] Activation observer failed:', error) }
          }
        }
      }
    })
  }

  private revokeResources(extensionId: string): void {
    this.agentLifetimes.get(extensionId)?.abort()
    this.agentLifetimes.delete(extensionId)
    for (const [token, grant] of this.resourceGrants) if (grant.extensionId === extensionId) this.resourceGrants.delete(token)
    for (const [key, token] of this.appTokens) if (!this.resourceGrants.has(token)) this.appTokens.delete(key)
    for (const [key, document] of this.appDocuments) {
      if (document.extensionId === extensionId) this.retireAppDocument(key)
    }
    for (const [key, documentKey] of this.appDocumentKeys) {
      if (!this.appDocuments.has(documentKey)) this.appDocumentKeys.delete(key)
    }
  }

  setEnabled(extensionId: string, enabled: boolean, guard?: { expectedGeneration?: number; assertCurrent(): void; onCommitted?(): void }): Promise<InstalledExtension> {
    return this.mutate(async () => {
      try {
        guard?.assertCurrent()
        if (!enabled) await this.settleExtensionDocuments(extensionId, { forceOnFailure: true })
        const committed = await this.exclusive(async () => {
          const registry = await this.registry.read()
          const record = this.requireInstalled(registry, extensionId)
          if (guard && record.generation !== guard.expectedGeneration) throw new ExtensionOperationError('unavailable', 'The installation changed after approval.')
          if (enabled && this.blockedByMarketplace(record)) throw new ExtensionOperationError('disabled', '此版本已被插件市场撤销信任。')
          if (guard && enabled && (await inspectExtensionBundle(this.packageRoot(extensionId))).contentDigest !== record.contentDigest) throw new ExtensionOperationError('unavailable', 'Installed package files changed; enablement has not been changed.')
          const { enabledBeforeUninstall: _uninstallIntent, ...retained } = record
          const next = { ...retained, enabled, generation: (record.generation ?? 0) + 1 }
          const projected = await this.project(next)
          guard?.assertCurrent()
          const change = await this.writeRegistry({ ...registry, installations: registry.installations.map((entry) => entry.id === extensionId ? next : entry) }, {
            assertCurrent: () => {
              guard?.assertCurrent()
              if (enabled && this.blockedByMarketplace(record)) throw new ExtensionOperationError('disabled', '此版本已被插件市场撤销信任。')
            },
          })
          guard?.onCommitted?.()
          if (!enabled) this.revokeResources(extensionId)
          return { projected, change }
        })
        await this.notifyHostRuntimeChange(committed.change)
        return committed.projected
      } finally {
        this.closingExtensions.delete(extensionId)
        if (this.pendingMcpChanges.size > 0) {
          await this.flushPendingMcpChanges()
        }
      }
    })
  }

  uninstall(extensionId: string, guard?: { keepData?: boolean; expectedGeneration?: number; assertCurrent(): void; onCommitted?(): void }): Promise<ExtensionsSnapshot> {
    return this.mutate(async () => {
      try {
        guard?.assertCurrent()
        await this.settleExtensionDocuments(extensionId, { forceOnFailure: true })
        const disabled = await this.exclusive(async () => {
          const registry = await this.registry.read()
          const record = registry.installations.find((entry) => entry.id === extensionId)
          if (!record) throw new ExtensionOperationError('not_found', 'Extension was not found.')
          if (guard?.expectedGeneration !== undefined && record.generation !== guard.expectedGeneration) throw new ExtensionOperationError('unavailable', 'The installation changed after approval.')
          const destination = this.packageRoot(extensionId)
          const desiredEnabled = record.enabledBeforeUninstall ?? record.enabled
          const disabledRecord = { ...record, enabled: false, enabledBeforeUninstall: desiredEnabled, generation: (record.generation ?? 0) + 1, trustedCommandHooks: undefined }
          // A failed filesystem cleanup leaves a disabled, visible installation
          // that can be retried; it never leaves live capabilities over partial files.
          const disabledRegistry = {
            ...registry,
            installations: registry.installations.map((entry) => entry.id === extensionId ? disabledRecord : entry),
          }
          guard?.assertCurrent()
          const change = await this.writeRegistry(disabledRegistry)
          guard?.onCommitted?.()
          this.revokeResources(extensionId)
          this.revokeIconGrant(extensionId)
          return { destination, change, desiredEnabled, record: disabledRecord }
        })
        // Release runtime file handles before removing package bytes on Windows.
        await this.notifyHostRuntimeChange(disabled.change)
        if(parseExtensionManifest(disabled.record.manifest).contributes.apps.some(app=>app.capabilities?.connectionsV1)) {
          const {removeInstallationConnections}=await import('../connections/account-oauth')
          removeInstallationConnections(extensionId)
        }
        if(parseExtensionManifest(disabled.record.manifest).contributes.apps.some(app=>app.capabilities?.actionProposalsV1)) {
          const {getDb}=await import('../persistence/database/app-database')
          const db=getDb()
          if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='secretary_extension_decisions'").get())db.transaction(()=>{
            db.prepare('DELETE FROM secretary_extension_decisions WHERE installation=?').run(extensionId)
            db.prepare("UPDATE secretary_work_proposals SET status=CASE WHEN status='pending' THEN 'dismissed' ELSE status END,payload=json_remove(payload,'$.installation') WHERE kind='extension_action' AND json_valid(payload) AND json_extract(payload,'$.installation')=?").run(extensionId)
          })()
        }
        const removed = await this.exclusive(async () => {
          guard?.assertCurrent()
          const registry = await this.registry.read()
          const record = registry.installations.find(entry => entry.id === extensionId)
          if (!record) throw new ExtensionOperationError('not_found', 'Extension was not found.')
          if (!sameInstallationIdentity(record, disabled.record) || record.enabledBeforeUninstall !== disabled.record.enabledBeforeUninstall) {
            throw new ExtensionOperationError('unavailable', 'The installation changed while closing. Its package and data have been retained.')
          }
          const chosen = recordUninstallChoice(registry, parseExtensionManifest(record.manifest).id)
          guard?.assertCurrent()
          await removeExtensionPackageDirectory(this.packagesRoot, disabled.destination)
          if (guard?.keepData === false) await this.removeStoredData(record)
          else if (guard?.keepData !== true) await this.clearAgentData(record.id)
          // An exact external reference can require this identity even when the
          // package itself owns no files. Its owner decides whether it exists.
          const keepData = guard?.keepData !== false && (await this.hasStoredData(record)
            || await this.hasExternalReferences?.(record.id, parseExtensionManifest(record.manifest)))
          const next = { ...chosen, installations: chosen.installations.flatMap((entry) => {
            if (entry.id !== extensionId) return entry
            if (!keepData) return []
            const { enabledBeforeUninstall: _uninstallIntent, ...retained } = entry
            return { ...retained, installed: false, enabled: disabled.desiredEnabled }
          }) }
          const change = await this.writeRegistry(next)
          return { snapshot: await this.snapshot(next), change }
        })
        await this.notifyHostRuntimeChange(removed.change)
        const removedMcpIds = Object.keys(readStoredMcp(disabled.record.mcp).mcp?.declarations ?? {})
          .map(localId => pluginMcpId(extensionId, localId))
        if (removedMcpIds.length > 0) {
          for (const listener of this.mcpRemovedListeners) {
            try { listener(removedMcpIds) } catch (error) { console.error('[Extensions] MCP removal observer failed:', error) }
          }
        }
        return removed.snapshot
      } finally {
        this.closingExtensions.delete(extensionId)
        if (this.pendingMcpChanges.size > 0) {
          await this.flushPendingMcpChanges()
        }
      }
    })
  }

  updateSetting(extensionId: string, settingId: string, value: unknown): Promise<InstalledExtension> {
    return this.updateSettings(extensionId, { [settingId]: value })
  }

  /** One validated write; public settings and unknown retained fields remain owned by the plugin store. */
  updateSettings(extensionId: string, values: Readonly<Record<string, unknown>>, guard?: {
    expectedGeneration?: number; expectedSettings: InstalledExtension['settings']; assertCurrent(): void; onCommitted?(): void
  }): Promise<InstalledExtension> {
    return this.mutate(async () => {
      try {
        return await this.exclusive(async () => {
          guard?.assertCurrent()
          const record = this.requireInstalled(await this.registry.read(), extensionId)
          const manifest = parseExtensionManifest(record.manifest)
          for (const [settingId, value] of Object.entries(values)) {
            const setting = manifest.contributes.settings.find((entry) => entry.id === settingId)
            if (!setting || !acceptsExtensionSetting(setting, value)) throw new ExtensionOperationError('invalid_setting', 'The value does not match a setting declared by this extension.')
          }
          const saved = await this.readSettingsDocument(extensionId)
          if (guard && (record.generation !== guard.expectedGeneration || manifest.contributes.settings.some(setting => {
            if (!Object.hasOwn(values, setting.id)) return false
            const current = Object.hasOwn(saved.values, setting.id) ? saved.values[setting.id] : setting.default
            return !isDeepStrictEqual(current, guard.expectedSettings[setting.id])
          }))) throw new ExtensionOperationError('unavailable', 'Plugin settings changed after review.')
          guard?.assertCurrent()
          await writeExtensionJson(this.root, `data/${extensionId}/settings.json`, { ...saved, values: { ...saved.values, ...values } })
          guard?.onCommitted?.()
          const projected = await this.project(record)
          for (const listener of this.settingsListeners) {
            try { listener(extensionId) } catch (error) { console.error('[Extensions] Settings observer failed:', error) }
          }
          const mcpDeclarations = Object.keys(readStoredMcp(record.mcp).mcp?.declarations ?? {})
          for (const localId of mcpDeclarations) {
            this.pendingMcpChanges.add(pluginMcpId(extensionId, localId))
          }
          return projected
        })
      } finally {
        if (this.pendingMcpChanges.size > 0) {
          await this.flushPendingMcpChanges()
        }
      }
    })
  }

  private requireApp(record: StoredInstallation, appId: string): ExtensionManifestV1['contributes']['apps'][number] {
    const app = parseExtensionManifest(record.manifest).contributes.apps.find((entry) => entry.id === appId)
    if (!app) throw new ExtensionOperationError('not_found', 'This extension app was not found.')
    return app
  }

  private async replaceAppDocument(appKey: string, open: () => Promise<ExtensionAppDocument>): Promise<ExtensionAppDocument> {
    // A checkpoint can re-enter the registry. Settle outside the lock, then
    // only replace the exact instance whose close operation we awaited.
    for (;;) {
      const previousKey = this.appDocumentKeys.get(appKey)
      if (previousKey) await this.settleAppDocument(`${EXTENSION_RESOURCE_SCHEME}://${previousKey}`)
      const opened = await this.exclusive(async () => {
        if (this.appDocumentKeys.get(appKey) !== previousKey) return undefined
        return open()
      })
      if (opened) return opened
    }
  }

  async readAppDocument(extensionId: string, appId: string, options: { ownerPage?: AbortSignal; instanceId?: string; popoverSafeModeShortcut?: string; contextPolicy?: ContextPolicyTargetInput; documents?: ExtensionDocumentsBinding; workbench?: ExtensionWorkbenchContext; assertWorkbenchCurrent?: () => void } = {}): Promise<ExtensionAppDocument> {
    const appKey = JSON.stringify([extensionId, appId, options.instanceId ?? null])
    return this.replaceAppDocument(appKey, async () => {
      if (this.closingExtensions.has(extensionId)) throw new ExtensionOperationError('unavailable', 'This extension is closing.')
      const record = this.requireInstalled(await this.registry.read(), extensionId, true)
      const app = this.requireApp(record, appId)
      if (app.hostSurface === 'chat' || !app.entry) {
        throw new ExtensionOperationError('unavailable', 'Host-rendered chat apps do not expose an iframe document.')
      }
      if (app.capabilities?.documentsV1 && !options.documents && !app.requirements?.some(item => item.capability === 'documentsV1' && item.optional)) throw new ExtensionOperationError('unavailable', 'Open this app with a registered workspace binding.')
      if (
        app.capabilities?.conversationDraftsV1
        && !options.documents
        && !options.workbench
        && !app.requirements?.some(item => item.capability === 'conversationDraftsV1' && item.optional)
      ) throw new ExtensionOperationError('unavailable', 'Document references require a bound workspace.')
      for (const capability of ['browserV1', 'terminalV1', 'gitReviewV1', 'assistantHubV1'] as const) {
        if (app.capabilities?.[capability] && !options.workbench && !app.requirements?.some(item => item.capability === capability && item.optional)) throw new ExtensionOperationError('unavailable', 'Open this app with a workbench target binding.')
      }
      const packageRoot = this.packageRoot(extensionId)
      // Resource authority is derived from the retained package, never trusted
      // from a persisted cache or a contribution supplied by the page.
      const protectedResources = (await inspectExtensionCapabilityResources(packageRoot, undefined, parseExtensionManifest(record.manifest).contributes.skills?.map((skill) => skill.entry))).protectedResources
      if (isProtectedExtensionResource(protectedResources, app.entry)) {
        throw new ExtensionOperationError('invalid_package_path', 'An app entry cannot expose Host plugin or capability resources.')
      }
      const html = await readExtensionText(packageRoot, app.entry)
      const settings = (await this.project(record)).settings
      options.ownerPage?.throwIfAborted()
      let token = app.capabilities?.fileLeasesV1 || app.capabilities?.workspaceSlotsV1 || app.capabilities?.modalityV1 || app.capabilities?.pluginServiceV1 || app.capabilities?.viewportSnapshotV1 || app.capabilities?.surfaceSlotsV1 ? undefined : this.appTokens.get(appKey)
      if (!token) {
        token = randomUUID()
        this.appTokens.set(appKey, token)
      }
      this.resourceGrants.set(token, { extensionId, packageRoot, app, protectedResources, ...(app.capabilities?.workspaceSlotsV1 && { slotAssets: new Map() }), media: !!app.capabilities?.pluginServiceV1, ...(app.capabilities?.viewportSnapshotV1 ? { snapshotFiles: new Set<string>() } : {}) })
      const entryDirectory = app.entry.includes('/') ? app.entry.slice(0, app.entry.lastIndexOf('/') + 1) : ''
      const baseUrl = `${EXTENSION_RESOURCE_SCHEME}://${token}/${entryDirectory.split('/').map(encodeURIComponent).join('/')}`
      const manifest = parseExtensionManifest(record.manifest)
      const allowWorkbenchScope = this.isVerifiedBundledWorkbenchPackage(record, manifest)
      const policy = appContentSecurityPolicy(token, allowWorkbenchScope && manifest.id === 'hbs.secretary', !!app.capabilities?.surfaceSlotsV1)
      // Host policy and base precede all untrusted markup.
      // The iframe has no same-origin or preload access. form-action 'none'
      // blocks navigation while allow-forms permits local JS submit handlers.
      const settingsJson = JSON.stringify(settings).replace(/</gu, '\\u003c')
      const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(policy)}"><base href="${escapeAttribute(baseUrl)}"><script type="application/json" id="hbs-extension-settings">${settingsJson}</script></head><body>${html}</body></html>`
      const documentKey = `${token}/.hbs-app/${randomUUID()}`
      const previous = this.appDocumentKeys.get(appKey)
      if (previous) {
        this.retireAppDocument(previous)
        if (!previous.startsWith(token + '/')) this.resourceGrants.delete(previous.split('/')[0])
      }
      this.appDocumentKeys.set(appKey, documentKey)
      const contextAccess = options.contextPolicy && app.capabilities?.contextPolicyV1
      const capabilities = { ...app.capabilities }
      delete capabilities.contextPolicyV1; delete capabilities.documentsV1; delete capabilities.conversationDraftsV1
      if (!options.workbench) { delete capabilities.browserV1; delete capabilities.terminalV1; delete capabilities.gitReviewV1; delete capabilities.assistantHubV1 }
      if (contextAccess) capabilities.contextPolicyV1 = contextAccess
      if (options.documents && app.capabilities?.documentsV1) capabilities.documentsV1 = app.capabilities.documentsV1
      if ((options.documents || options.workbench) && app.capabilities?.conversationDraftsV1) capabilities.conversationDraftsV1 = app.capabilities.conversationDraftsV1
      this.appDocuments.set(documentKey, { bundledSecretary:allowWorkbenchScope && manifest.id==='hbs.secretary',extensionId, appId, body: srcDoc, policy, capabilities, closeHandshake: app.closeHandshake, abort: new AbortController(),
        ownerPage: options.ownerPage,
        ...(options.popoverSafeModeShortcut ? { popoverSafeModeShortcut: options.popoverSafeModeShortcut } : {}),
        ...(options.workbench ? { workbench: Object.freeze({ ...options.workbench }), assertWorkbenchCurrent: options.assertWorkbenchCurrent } : {}),
        ...(options.documents ? { documents: options.documents } : {}),
        ...(contextAccess ? { contextPolicy: Object.freeze({ ...options.contextPolicy!, selection: Object.freeze({ ...options.contextPolicy!.selection }) }), contextAccess } : {}) })
      const url = `${EXTENSION_RESOURCE_SCHEME}://${documentKey}`
      const workbenchResourceScopes = Object.fromEntries((app.requirements ?? []).flatMap(requirement => requirement.capability === 'assistantHubV1' || requirement.capability === 'browserV1' || requirement.capability === 'terminalV1'
        ? [[requirement.capability, requirement.scope === 'workbench' && (allowWorkbenchScope || requirement.capability === 'assistantHubV1') ? 'workbench' : 'workspace']] : []))
      return { extensionId, packageId: manifest.id, appId, title: app.title, srcDoc, url,
        ...(capabilities.uiEnvironmentV1 && this.pluginUi && { uiModules: this.pluginUi.modules }),
        ...(app.closeHandshake && { closeHandshake: true }),
        ...(allowWorkbenchScope && manifest.id === 'hbs.secretary' ? { bundledSecretary: true } : {}),
        ...(options.workbench ? { workbenchResourceScopes } : {}),
        ...(options.workbench ? { workbenchContext: options.workbench } : {}),
        ...(Object.keys(capabilities).length ? { capabilities } : {}),
        ...(options.documents ? { workspaceId: options.documents.workspaceId, workspaceName: options.documents.workspaceName } : {}),
        ...(contextAccess ? { contextSessionId: options.contextPolicy!.sessionId! } : {}) }
    })
  }

  private bundledBrowserDigest?: string
  private readonly bundledWorkbenchSources = new Map<string, { digest: string; directory: string }>()

  private isVerifiedBundledWorkbenchPackage(record: StoredInstallation, manifest: ExtensionManifestV1): boolean {
    const registeredDigest = this.bundledWorkbenchSources.get(manifest.id)?.digest
    if (registeredDigest !== undefined) {
      return !!record.contentDigest && record.contentDigest === registeredDigest
    }
    return record.bundledPackageId === manifest.id
  }

  private retireAppDocument(key: string): void {
    const document = this.appDocuments.get(key)
    for (const [token, child] of this.resourceGrants) if (child.parentKey === key) this.resourceGrants.delete(token)
    const token = key.split('/')[0]!
    if (this.resourceGrants.get(token)?.slotAssets || document?.capabilities?.modalityV1 || document?.capabilities?.fileLeasesV1) this.resourceGrants.delete(token)
    this.appDocuments.delete(key)
    document?.abort.abort(new Error('extension_app_instance_retired'))
  }

  private readonly advancedListeners = new Set<(event: { documentUrl: string; capability: 'pluginServiceV1' | 'agentRuntimeV1' | 'modalityV1' | 'predictionV1'; value: unknown }) => void>()

  onAdvancedChanged(listener: (event: { documentUrl: string; capability: 'pluginServiceV1' | 'agentRuntimeV1' | 'modalityV1' | 'predictionV1'; value: unknown }) => void) {
    this.advancedListeners.add(listener)
    return () => this.advancedListeners.delete(listener)
  }

  private publishAdvanced(extensionId: string, capability: 'pluginServiceV1' | 'agentRuntimeV1', value: unknown, server?: string, appId?:string) {
    for (const [key, doc] of this.appDocuments) {
      if (doc.extensionId !== extensionId || appId && doc.appId !== appId || !doc.capabilities?.[capability] || doc.closing || this.closingExtensions.has(extensionId)) continue
      const grant = this.resourceGrants.get(key.split('/')[0])
      const rule = grant?.app.requirements?.find(item => item.capability === 'pluginServiceV1')
      if (!grant || server && rule && 'server' in rule && rule.server && rule.server !== server) continue
      for (const listener of this.advancedListeners) listener({ documentUrl: EXTENSION_RESOURCE_SCHEME + '://' + key, capability, value })
    }
  }

  ownedServiceKeys(extensionId: string) {
    const record = this.requireInstalled(this.registry.readSync(), extensionId, true)
    if (!this.availableForRuntime(record)) throw new Error('Plugin service unavailable.')
    return Object.keys(readStoredMcp(record.mcp).mcp?.declarations ?? {})
  }

  async grantDroppedFileLeases(extensionId: string, appId: string, documentUrl: string, paths: unknown, validateSender: () => void) {
    const url = new URL(documentUrl), doc = this.appDocuments.get(url.hostname + url.pathname), grant = this.resourceGrants.get(url.hostname)
    const current = () => {
      validateSender()
      if (!doc?.capabilities?.fileLeasesV1 || !grant || doc.closing || doc.abort.signal.aborted || this.closingExtensions.has(extensionId)
        || !this.matchesAppDocument(documentUrl, extensionId, appId)) throw new Error('Missing document capability.')
    }
    current()
    try { return await (grant!.fileLeases ??= new ExtensionFileLeases(url.hostname, doc!.abort.signal)).grant(paths, current) }
    catch { throw new Error('无法授权选中的本地文件。') }
  }

  onAppDocumentClosed(documentUrl:string, callback:()=>void) {
    const url=new URL(documentUrl), doc=this.appDocuments.get(url.hostname+url.pathname)
    if(!doc || doc.abort.signal.aborted) callback()
    else doc.abort.signal.addEventListener('abort',callback,{once:true})
  }
  async advancedRequest(extensionId: string, appId: string, documentUrl: string, raw: unknown, environment?: unknown, validateSender?: () => void) {
    if (!isExtensionRecord(raw) || typeof raw.type !== 'string') throw new Error('Invalid extension request.')
    const requestCapabilities: Readonly<Record<string, AdvancedCapability | undefined>> = {
      ...Object.fromEntries(['list','probe-cli','connect-cli','start-oauth','upgrade-scopes','cancel-oauth','disconnect'].map(m=>['connections:'+m,'connectionsV1' as const])),
      ...Object.fromEntries(['list','create','resolve','decisions','ack'].map(m=>['action-proposals:'+m,'actionProposalsV1' as const])),
      ...Object.fromEntries(['list','inspect','run','status','ack','cancel'].map(m=>['capability:'+m,'businessCapabilitiesV1' as const])),
      ...Object.fromEntries(['list','inspect','put','event','run','ack','cancel'].map(m=>['background:'+m,'backgroundTasksV1' as const])),
      ...Object.fromEntries(['list','runs','create','pause','resume','delete','dry-run'].map(m=>['automations:'+m,'automationsV1' as const])),
      'plugin-service:call': 'pluginServiceV1', 'plugin-service:store-media': 'pluginServiceV1',
      'prediction:suggest': 'predictionV1', 'prediction:cancel': 'predictionV1', 'prediction:reset-profile': 'predictionV1', 'prediction:record-feedback': 'predictionV1',
      'prediction:observe': 'predictionV1',
      'prediction:environment': 'predictionV1', 'prediction:history': 'predictionV1',
      'prediction:dictation': 'predictionV1', 'prediction:dictation-check': 'predictionV1',
      'command-picker:list':'commandPickerV1','command-picker:invalidate':'commandPickerV1',
      'host-command:open':'commandPickerV1','host-command:commit':'commandPickerV1','host-command:cancel':'commandPickerV1',
      'model-picker:list': 'modelPickerV1', 'model-picker:read': 'modelPickerV1', 'model-picker:invalidate': 'modelPickerV1',
      'host-model:open': 'modelPickerV1', 'host-model:commit': 'modelPickerV1', 'host-model:cancel': 'modelPickerV1',
      'modality:get-capabilities': 'modalityV1', 'modality:tts-synthesize': 'modalityV1', 'modality:stt-transcribe': 'modalityV1', 'modality:image-generate': 'modalityV1', 'modality:video-generate': 'modalityV1', 'modality:model3d-generate': 'modalityV1',
      'modality:live-voice-open': 'modalityV1', 'modality:live-voice-audio': 'modalityV1', 'modality:live-voice-end-input': 'modalityV1', 'modality:cancel': 'modalityV1',
      'conversation-drafts:attach-lease': 'fileLeasesV1',
      'conversation-drafts:attach-media': 'mediaPreviewV1',
      'file-leases:pick': 'fileLeasesV1', 'file-leases:list': 'fileLeasesV1', 'file-leases:revoke': 'fileLeasesV1',
      'file-leases:save-stream-begin': 'fileLeasesV1', 'file-leases:save-stream-chunk': 'fileLeasesV1',
      'file-leases:save-stream-finish': 'fileLeasesV1', 'file-leases:save-stream-abort': 'fileLeasesV1',
      'workspace-slots:request': 'workspaceSlotsV1',
      'surface-slots:list': 'surfaceSlotsV1', 'surface-slots:resolve': 'surfaceSlotsV1',
      'agent-runtime:list-sessions': 'agentRuntimeV1', 'agent-runtime:archive-session': 'agentRuntimeV1', 'agent-runtime:unarchive-session': 'agentRuntimeV1', 'agent-runtime:trash-session': 'agentRuntimeV1', 'agent-runtime:restore-session': 'agentRuntimeV1', 'agent-runtime:delete-session': 'agentRuntimeV1',
      'agent-runtime:memory': 'agentRuntimeV1', 'agent-runtime:instance':'agentRuntimeV1', 'agent-runtime:context':'agentRuntimeV1',
      'agent-runtime:list-shortcuts': 'agentRuntimeV1',
      'agent-runtime:run-turn': 'agentRuntimeV1', 'agent-runtime:abort-turn': 'agentRuntimeV1',
      'viewport-snapshot:capture': 'viewportSnapshotV1',
      'media-preview:resolve-resource': 'mediaPreviewV1',
    }
    const capability = Object.hasOwn(requestCapabilities, raw.type) ? requestCapabilities[raw.type] : undefined
    const url = new URL(documentUrl), key = url.hostname + url.pathname
    const doc = this.appDocuments.get(key), grant = this.resourceGrants.get(url.hostname)
    if (!doc || !grant || !capability || !doc.capabilities?.[capability]) throw new Error('Missing document capability.')
    const assertCurrent = () => {
      validateSender?.()
      if (doc.closing || doc.abort.signal.aborted || this.closingExtensions.has(extensionId) || !this.matchesAppDocument(documentUrl, extensionId, appId))
        throw new Error('Extension document expired.')
    }
    assertCurrent()
    const picker = async () => {
      const { ExtensionModelPicker } = await import('./extension-model-picker')
      const mounts = doc.capabilities?.workspaceSlotsV1 && await import('./extension-workspace-files')
      const access = doc.capabilities?.modelPickerV1
      const current = () => this.readWorkbenchInstallations().find(item => item.installed && item.enabled && item.id === extensionId)
      const owner = current()
      if (!access || !owner) throw new Error('Model selection unavailable.')
      const requirement = grant.app.requirements?.find(item => item.capability === 'modelPickerV1')
      const scope: import('./extension-model-picker').PickerOwner = {
        installationId: extensionId, appId, access,
        generation: JSON.stringify([owner.lineage, owner.generation, owner.contentDigest]),
        workspace: JSON.stringify([doc.documents?.workspaceId, doc.workbench?.workspaceId]),
        purposes: requirement?.capability === 'modelPickerV1' ? requirement.purposes : undefined,
        secretary: !!(doc.bundledSecretary && doc.capabilities?.assistantHubV1 === 'read-write'),
        hasProfile: id => !!this.resolveWorkspaceSessionProfile({ extensionId, sessionProfileId: id }),
        mount: mounts ? (slot, collection) => mounts.predictionMount(this, extensionId, slot, collection) : undefined,
        assertCurrent: () => {
          assertCurrent()
          doc.assertWorkbenchCurrent?.()
          const live = current()
          if (!live || live.generation !== owner.generation || live.lineage !== owner.lineage
            || doc.capabilities?.modelPickerV1 !== access) throw new Error('Model selection expired.')
        },
      }
      scope.assertCurrent()
      return { service: doc.modelPicker ??= new ExtensionModelPicker(), scope }
    }
    if(capability==='commandPickerV1'){
      const {ExtensionCommandPicker}=await import('./extension-command-picker')
      const current=()=>this.readWorkbenchInstallations().find(item=>item.enabled&&item.installed&&item.id===extensionId)
      const owner=current()
      const access=doc.capabilities.commandPickerV1
      if(!owner||!access)throw new Error('命令选择器不可用')
      return (doc.commandPicker??=new ExtensionCommandPicker()).request({
        access,extensionId,appId,packageId:owner.manifest.id,actions:owner.manifest.contributes.actions,
        secretary:!!(doc.bundledSecretary&&doc.capabilities.assistantHubV1==='read-write'),
        assertCurrent:()=>{
          assertCurrent()
          doc.assertWorkbenchCurrent?.()
          const latest=current()
          if(!latest||latest.generation!==owner.generation||latest.lineage!==owner.lineage
            ||latest.contentDigest!==owner.contentDigest||doc.capabilities?.commandPickerV1!==access)throw new Error('命令授权已失效')
        }
      },raw)
    }
    if (capability === 'modelPickerV1') {
      const { service, scope } = await picker()
      return service.request(scope, raw)
    }
    if (capability === 'businessCapabilitiesV1') {
      const { capabilityPageRequest } = await import('./public-capabilities')
      assertCurrent()
      const result = await capabilityPageRequest({ installationId: extensionId, appId, assertCurrent, signal: doc.abort.signal,
        access: doc.capabilities.businessCapabilitiesV1!, leases: grant.fileLeases }, raw)
      assertCurrent()
      return result
    }
    if (capability === 'backgroundTasksV1') {
      const { backgroundPageRequest } = await import('./background-runtime')
      assertCurrent()
      const result = await backgroundPageRequest({ installationId: extensionId, appId, assertCurrent,
        access: doc.capabilities.backgroundTasksV1!, leases: grant.fileLeases, documentUrl }, raw)
      assertCurrent()
      return result
    }
    if (capability==='connectionsV1' || capability==='actionProposalsV1' || capability==='automationsV1') {
      const requirement=grant.app.serviceRequirements?.find(r=>r.capability==='connectionsV1')
      const providers=requirement && 'providers' in requirement ? requirement.providers : undefined
      const owner={installationId:extensionId,bundledSecretary:doc.bundledSecretary,browserAccess:!!doc.capabilities.browserV1,appId,assertCurrent,signal:doc.abort.signal}
      assertCurrent()
      let result:unknown
      if(capability==='connectionsV1') {
        const {connectionRequest}=await import('../connections/connection-center')
        const {getDb}=await import('../persistence/database/app-database')
        assertCurrent()
        result=await connectionRequest(owner.bundledSecretary ? secretaryStore().db : getDb(),owner,doc.capabilities.connectionsV1!,providers,raw)
      } else if(capability==='actionProposalsV1') {
        const {extensionProposalRequest,resolvePluginProposal}=await import('../secretary/secretary-extension-events')
        const {pluginProposalDatabase}=await import('./plugin-proposal-database')
        assertCurrent()
        if(raw.type==='action-proposals:create')result=await secretaryExtensionRequest(extensionId,'proposeExtensionAction',raw)
        else if(raw.type==='action-proposals:resolve')result=await resolvePluginProposal(pluginProposalDatabase(),extensionId,raw,assertCurrent)
        else result=extensionProposalRequest(pluginProposalDatabase(),extensionId,raw)
      } else {
        const {automationRequest}=await import('./plugin-automations')
        assertCurrent()
        result=await automationRequest(owner,doc.capabilities.automationsV1!,raw,doc.capabilities.connectionsV1 ? providers ?? ['google','microsoft','github','email','mcp'] : [])
      }
      assertCurrent()
      return result
    }
    if (capability === 'fileLeasesV1' && doc.capabilities.fileLeasesV1) {
      const leases = grant.fileLeases ??= new ExtensionFileLeases(url.hostname, doc.abort.signal)
      try {
        if (raw.type === 'conversation-drafts:attach-lease') {
          if (doc.capabilities.conversationDraftsV1 !== 'attach-references') throw new Error('Missing draft capability.')
          const { retainChatStoredFile, discardUnpublishedChatStoredFile } = await import('../persistence/chat-stored-file')
          const lease = await leases.open(raw.leaseId)
          try {
            const storedFile = await retainChatStoredFile(lease.handle.fd, Number(lease.size), AbortSignal.any([lease.signal, doc.abort.signal]))
            try {
              await lease.check()
              assertCurrent()
              return { name: path.basename(lease.absolutePath), mimeType: lease.mime, storedFile }
            } catch (error) {
              await discardUnpublishedChatStoredFile(storedFile)
              throw error
            }
          } finally { await lease.handle.close() }
        }
        return await leases.request(raw, doc.capabilities.fileLeasesV1, assertCurrent, async target => {
          if (doc.capabilities?.workspaceSlotsV1 !== 'read-write') throw new Error('Workspace write access required.')
          return (await import('./extension-workspace-files')).workspaceSaveDestination(this, extensionId, target, assertCurrent)
        })
      } catch (error) {
        if (error && typeof error === 'object' && ('path' in error || 'syscall' in error)) throw new Error('本地文件操作失败。')
        throw error
      }
    }
    if (raw.type === 'conversation-drafts:attach-media') {
      if (doc.capabilities.conversationDraftsV1 !== 'attach-references') throw new Error('Missing draft capability.')
      const { retainExtensionDraftMedia } = await import('./extension-draft-media')
      const check = () => {
        assertCurrent()
        doc.assertWorkbenchCurrent?.()
        if (this.resourceGrants.get(url.hostname) !== grant || grant.extensionId !== extensionId
          || this.appDocuments.get(key) !== doc) throw new Error('Extension document expired.')
      }
      try {
        const result = await retainExtensionDraftMedia({
          manager: this, root: this.root, installationId: extensionId, token: url.hostname, raw,
          media: grant.media, slotAssets: grant.slotAssets, retained: doc.deliveredMedia ??= new Map(),
          signal: doc.abort.signal, assertCurrent: check,
        })
        check()
        return result
      } catch { throw new Error('媒体导出已更改或当前授权已失效，请重新选择。') }
    }
    if (raw.type === 'media-preview:resolve-resource' && doc.capabilities.mediaPreviewV1) {
      return await this.resolveMediaPreviewResource({
        extensionId,
        documentKey: key,
        docToken: url.hostname,
        doc,
        grant,
        raw,
        assertCurrent,
      })
    }
    if (capability === 'modalityV1' && doc.capabilities.modalityV1) {
      const { ExtensionModalityBridge } = await import('./extension-modality-bridge')
      assertCurrent()
      const bridge = grant.modality ??= new ExtensionModalityBridge(this.root, extensionId, url.hostname, doc.capabilities.modalityV1, doc.abort.signal, value => {
        if (this.appDocuments.get(key) === doc && !doc.closing) for (const notify of this.advancedListeners) notify({ documentUrl, capability: 'modalityV1', value })
      }, task => {
        // Retiring a document drops its grant before the last provider callback.
        this.closingLiveCalls.set(task, doc.abort.signal)
        const release = () => { this.closingLiveCalls.delete(task) }
        void task.then(release, release)
      })
      const modelBinding = raw.type === 'modality:live-voice-open' ? raw.modelBinding : isExtensionRecord(raw.request) ? raw.request.modelBinding : undefined
      if (doc.capabilities.modelPickerV1 && /^modality:(tts-synthesize|stt-transcribe|image-generate|video-generate|model3d-generate|live-voice-open)$/u.test(raw.type) && !modelBinding) {
        throw new Error('Select a model before using this modality.')
      }
      const bound = modelBinding !== undefined ? await picker() : undefined
      const result = await bridge.request(raw, bound && (operation => bound.service.resolve(bound.scope, modelBinding, operation)))
      assertCurrent()
      return result
    }
    if (capability === 'predictionV1' && doc.capabilities.predictionV1) {
      const { requestExtensionPrediction } = await import('../prediction/instruction-prediction-service')
      const mounts = doc.capabilities.workspaceSlotsV1 && await import('./extension-workspace-files')
      assertCurrent()
      const current = (id: string) => this.readWorkbenchInstallations().find(item => item.installed && item.enabled && item.id === id)
      const owner = current(extensionId)
      if (!owner) throw new Error('Prediction owner unavailable.')
      const secretary = doc.bundledSecretary && doc.capabilities.assistantHubV1
      const checkTimeline = doc.capabilities.agentRuntimeV1
        ? (await import('../harness/memory/app-instances')).checkPredictionTimeline : undefined
      assertCurrent()
      return requestExtensionPrediction({ root: this.root, installationId: extensionId, access: doc.capabilities.predictionV1, signal: doc.abort.signal,
        packageId: owner.manifest.id, appId, pending: doc.predictions ??= new Map(),
        secretary: secretary === 'read-write', installedAt: owner.installedAt,
        checkTimeline: checkTimeline && (scene => checkTimeline({id:extensionId,installedAt:owner.installedAt,appId},scene)),
        speech: doc.capabilities.modalityV1?.includes('stt') === true,
        binding: JSON.stringify([doc.documents?.workspaceId, secretary ? undefined : doc.workbench?.workspaceId]),
        mount: mounts ? (slot, collection) => mounts.predictionMount(this, extensionId, slot, collection) : undefined,
        hasProfile: (id, slotId) => !!this.resolveWorkspaceSessionProfile({ extensionId, slotId, sessionProfileId: id }),
        watchContributors: listener => this.onInstallationsChanged(listener),
        onExpired: receiptId => {
          if (this.appDocuments.get(key) === doc && !doc.closing) {
            for (const notify of this.advancedListeners) notify({ documentUrl, capability: 'predictionV1', value: { type: 'expired', receiptId } })
          }
        },
        direction: secretary ? (installationId, id) => {
          const contributor = current(installationId)
          const entry = contributor?.manifest.contributes.assistantExtensions?.predictionDirections?.find(item => item.id === id)
          return entry && { ...entry, generation: contributor?.generation }
        } : undefined,
        assertCurrent: () => {
          assertCurrent()
          doc.assertWorkbenchCurrent?.()
          const live = current(extensionId)
          if (!live || live.generation !== owner.generation || !doc.capabilities?.predictionV1) throw new Error('Prediction owner changed.')
        } }, raw)
    }
    if (raw.type === 'workspace-slots:request' && doc.capabilities.workspaceSlotsV1 && grant.slotAssets) {
      const { workspaceFileRequest, watchWorkspaceAssets } = await import('./extension-workspace-files')
      assertCurrent()
      if (!grant.watchingSlotAssets && isExtensionRecord(raw.action) && raw.action.type === 'resolve-asset-url') {
        watchWorkspaceAssets(this, extensionId, grant.slotAssets, doc.abort.signal)
        grant.watchingSlotAssets = true
      }
      const result = await workspaceFileRequest(this, extensionId, url.hostname, doc.capabilities.workspaceSlotsV1, raw.action, assertCurrent, grant.slotAssets, grant.fileLeases)
      assertCurrent()
      return result
    }
    assertCurrent()
    if (raw.type === 'plugin-service:call') {
      const keys = this.ownedServiceKeys(extensionId)
      const req = grant.app.requirements?.find(item => item.capability === 'pluginServiceV1')
      const restricted = req && 'server' in req ? req.server : undefined
      const server = raw.server ?? restricted ?? (keys.length === 1 ? keys[0] : undefined)
      if (typeof server !== 'string' || !keys.includes(server) || restricted && restricted !== server) throw new Error('Unknown or ungranted plugin service.')
      if (this.readWorkbenchInstallations().find(i=>i.id===extensionId)?.manifest.contributes.backgroundTasks?.some(({service})=>
        service?.server === server && [service.start,service.resume,service.query,service.cancel].some(tool=>tool && tool===raw.tool)))
        throw new Error('Reserved background operation.')
      return callPluginService({ installationId: extensionId, serverId: pluginMcpId(extensionId, server), server, tool: raw.tool, args: raw.args,
        fileLeases: async () => (await Promise.all([...this.resourceGrants.values()].filter(g => g.extensionId === extensionId && g.fileLeases)
          .map(g => g.fileLeases!.metadata()))).flat(),
        workspaceSlots: async () => (await import('./extension-workspace-files')).pluginWorkspaceMetadata(this, extensionId),
        readOnly: doc.capabilities.pluginServiceV1 !== 'read-write', readOnlyTools: req && 'readOnlyTools' in req ? req.readOnlyTools : undefined, signal: doc.abort.signal, assertCurrent,
        publish: value => this.publishAdvanced(extensionId, 'pluginServiceV1', value, server) })
    }
    if (raw.type === 'plugin-service:store-media') {
      if (doc.capabilities.pluginServiceV1 !== 'read-write') throw new Error('Writing media requires write access.')
      safeMediaName(raw.name)
      return writePluginMedia(this.root, extensionId, decodePluginMedia(raw.base64), raw.mimeType, assertCurrent)
    }
    if (capability === 'agentRuntimeV1') {
      assertCurrent()
      const record = this.requireInstalled(this.registry.readSync(), extensionId, true)
      const lifetime = this.agentLifetimes.get(extensionId) ?? new AbortController()
      this.agentLifetimes.set(extensionId, lifetime)
      const manifest = parseExtensionManifest(record.manifest)
      const surface = manifest.contributes.agentSurfaces?.find(item => item.id === doc.appId)
      if (raw.type === 'agent-runtime:memory' || raw.type === 'agent-runtime:instance') {
        const { appMemoryRequest,appInstanceRequest } = await import('../harness/memory/app-instances')
        const { getDb } = await import('../persistence/database/app-database')
        assertCurrent()
        const owner = { id:record.id, installedAt:record.installedAt, appId }
        const result = raw.type === 'agent-runtime:memory' ? appMemoryRequest(getDb(),owner,raw.request)
          : appInstanceRequest(getDb(),owner,raw.request)
        if (isExtensionRecord(raw.request) && ['restore','remove','save','dream_commit'].includes(String(raw.request.action))) {
          retireStaleActorTurns(owner)
        }
        return result
      }
      if (raw.type === 'agent-runtime:list-shortcuts') {
        const slot = raw.slotId
        if (typeof slot !== 'string' || !surface?.skillSlots?.includes(slot)
          || !manifest.contributes.skillSlots?.some(s => s.kind === 'ui' && s.id === slot)) throw new Error('Unknown skill shortcut.')
        const profile = manifest.contributes.sessionProfiles?.find(item => item.id === raw.sessionProfileId)
        if (raw.sessionProfileId !== undefined && !profile) throw new Error('Unknown session profile.')
        const { readSkillEnablementState, readSkillPresentationState } = await import('../assets/skill-presentation-store')
        const { independentSurface } = await import('@shared/workspace/capabilityPolicy')
        const { loadConfig } = await import('../config/config-store')
        const [state, presentation] = await Promise.all([readSkillEnablementState(), readSkillPresentationState()])
        assertCurrent()
        const policy = resolveSessionCapabilityPolicy(loadConfig(), {}, null, independentSurface(manifest.id, surface.id))
        return (manifest.contributes.skills ?? []).flatMap(skill => {
          const id = 'extension:' + manifest.id + ':' + skill.id
          const enabled = state.skills[id]?.enabled ?? skill.defaultEnabled ?? true
          const slots = presentation.skillOverrides[id]?.slots ?? presentation.groupOverrides['extension:' + manifest.id]?.slots ?? skill.slots
          if (!enabled || state.invalidSkillIds.has(id) || !slots?.includes(slot) || policy?.skills[id] === 'off'
            || profile?.skills && !profile.skills.includes(skill.id)) return []
          return [{ id: skill.id, name: skill.displayName ?? skill.id }]
        })
      }
      let skillKeys: string[] | undefined
      const turn = raw.request
      if (raw.type === 'agent-runtime:run-turn' && isExtensionRecord(turn) && (turn.skills !== undefined
        || manifest.contributes.sessionProfiles?.some(profile => profile.id === turn.sessionProfileId && profile.skills?.length))) {
        const { readSkillEnablementState } = await import('../assets/skill-presentation-store')
        const state = await readSkillEnablementState()
        skillKeys = manifest.contributes.skills?.filter(skill => {
          const id = `extension:${manifest.id}:${skill.id}`
          return !state.invalidSkillIds.has(id) && (Object.hasOwn(state.skills, id) ? state.skills[id].enabled : skill.defaultEnabled !== false)
        }).map(skill => skill.id)
        assertCurrent()
      }
      let incoming = raw
      let verifyRoute = assertCurrent
      let dispatchSignal = lifetime.signal
      let selectionKey: string | undefined
      if (raw.type === 'agent-runtime:run-turn' && isExtensionRecord(turn)
        && (turn.modelBinding !== undefined || doc.capabilities.modelPickerV1)) {
        const { service, scope } = await picker()
        const resolve = () => service.resolve(scope, turn.modelBinding, 'text.generate')
        const { item, scope: scene, thinkingTier, key, signal } = resolve()
        dispatchSignal = AbortSignal.any([lifetime.signal, doc.abort.signal, signal])
        if (turn.sessionKey !== (scene.sessionKey ?? scene.objectId) || turn.sessionProfileId !== scene.sessionProfileId
          || turn.modelId !== undefined || turn.modelTier !== undefined || turn.thinkingTier !== undefined
          || Array.isArray(turn.mediaFiles) && turn.mediaFiles.length && !item.capabilities.includes('vision')) {
          throw new Error('Model binding conflicts with the turn.')
        }
        selectionKey = key
        verifyRoute = () => {
          const live = resolve()
          if (live.item.identity !== item.identity || live.thinkingTier !== thinkingTier) throw new Error('Model binding changed.')
        }
        incoming = { ...raw, request: { ...turn, modelId: 'api_' + item.provider + '::' + item.model, thinkingTier } }
      }
      return requestExtensionAgentTurn({
        appId: doc.appId, installedAt: record.installedAt, selectionKey,
        root: this.root, extensionId, packageId: manifest.id, promptModuleKeys: manifest.contributes.promptModules?.map(module => module.id) ?? [],
        sessionProfiles: manifest.contributes.sessionProfiles, extensionName: manifest.name, skillKeys,
        serverKeys: this.ownedServiceKeys(extensionId), signal: dispatchSignal, assertCurrent: verifyRoute,
        publish: value => { if (!lifetime.signal.aborted) this.publishAdvanced(extensionId, 'agentRuntimeV1', value,undefined,doc.appId) },
      }, incoming)
    }
    const capture = raw.type === 'viewport-snapshot:capture'
    const input = capture ? raw.request : raw
    if (!isExtensionRecord(input)) throw new Error('Invalid surface request.')
    const { listSurfaceViews, resolveSurfaceView } = await import('./extension-surface-registry')
    assertCurrent()
    const language = isExtensionRecord(environment) && typeof environment.language === 'string' ? environment.language : undefined
    if (raw.type === 'surface-slots:list') return listSurfaceViews(this.readWorkbenchInstallations(), extensionId, input, language)
    if (input.instanceKey !== undefined && typeof input.instanceKey !== 'string' || input.appId !== undefined && typeof input.appId !== 'string') throw new Error('Invalid view target.')
    const initial = capture ? input.context : input.initialContext
    if (initial !== undefined && !jsonObject(initial)) throw new Error('Invalid surface context.')
    const prepared = await this.exclusive(async () => {
      assertCurrent()
      const { view, app, targetId, packageRoot, protectedResources, style } = await resolveSurfaceView(
        this.readWorkbenchInstallations(), extensionId, appId, input, capture, id => this.packageRoot(id), language)
      assertCurrent()
      if (style) return { style }
      const token = randomUUID()
      const instanceKey = typeof input.instanceKey === 'string' && view ? JSON.stringify([view.viewRef, input.instanceKey]) : undefined
      if (instanceKey) for (const [old, g] of this.resourceGrants) if (g.parentKey === key && g.instanceKey === instanceKey) this.resourceGrants.delete(old)
      this.resourceGrants.set(token, { instanceKey, extensionId: targetId, app, protectedResources, packageRoot, parentKey: key, media: true, ...(!capture && initial && jsonObject(initial) ? { initialContext: initial } : {}) })
      const documentUrl = EXTENSION_RESOURCE_SCHEME + '://' + token + '/' + app.entry.split('/').map(encodeURIComponent).join('/')
      return { token, documentUrl, view }
    })
    if (prepared.style) return prepared.style
    if (!capture) return { ...prepared.view, documentUrl: prepared.documentUrl, slotSessionToken: prepared.token }
    try {
      const { rasterizeExtensionViewport } = await import('./extension-viewport-rasterizer')
      const shot = await rasterizeExtensionViewport(prepared.documentUrl, input, environment, request => this.readResource(request), doc.abort.signal)
      assertCurrent()
      const receipt = await writePluginMedia(this.root, extensionId, shot.bytes, 'image/png', assertCurrent)
      assertCurrent()
      grant.snapshotFiles?.add(receipt.fileName)
      return { ...receipt, width: shot.width, height: shot.height }
    } finally { this.resourceGrants.delete(prepared.token) }
  }

  acceptsChildNavigation(parentUrl: string, childUrl: string): boolean {
    try {
      const parent = new URL(parentUrl), child = new URL(childUrl), grant = this.resourceGrants.get(child.hostname)
      return parent.protocol === EXTENSION_RESOURCE_SCHEME + ':' && child.protocol === parent.protocol
        && Boolean(grant?.app.entry) && grant?.parentKey === parent.hostname + parent.pathname
        && child.pathname === '/' + grant.app.entry!.split('/').map(encodeURIComponent).join('/')
    } catch { return false }
  }

  async readAppWorkbenchScope(extensionId: string, appId: string, documentUrl: string, capability: ExtensionWorkbenchCapability): Promise<ExtensionWorkbenchScope> {
    return this.exclusive(async () => {
      const record = this.requireInstalled(await this.registry.read(), extensionId, true)
      if (!this.matchesAppDocument(documentUrl, extensionId, appId)) throw new ExtensionOperationError('unavailable', 'This app document is no longer active.')
      const url = new URL(documentUrl), key = `${url.hostname}${url.pathname}`, document = this.appDocuments.get(key)!
      const access = document.capabilities?.[capability]
      const manifest = parseExtensionManifest(record.manifest)
      const requirement = this.requireApp(record, appId).requirements?.find(item => item.capability === capability)
      const requestedScope = requirement && 'scope' in requirement ? requirement.scope ?? 'workspace' : 'workspace'
      const resourceScope = requestedScope === 'workbench' && (capability === 'assistantHubV1' || this.isVerifiedBundledWorkbenchPackage(record, manifest))
        ? 'workbench'
        : 'workspace'
      if (!document.workbench || !access) throw new ExtensionOperationError('unavailable', 'This app has no grant for the requested workbench capability.')
      const assertCurrent = () => {
        if (document.abort.signal.aborted || document.closing || this.closingExtensions.has(extensionId) || this.appDocuments.get(key) !== document) throw new ExtensionOperationError('unavailable', 'This app document is no longer active.')
        document.assertWorkbenchCurrent?.()
      }
      assertCurrent()
      const leases = capability === 'assistantHubV1' && document.capabilities?.fileLeasesV1 ? this.resourceGrants.get(url.hostname)?.fileLeases : undefined
      return { ...document.workbench, ...(leases && { openFileLease: leases.open.bind(leases) }), installationId: extensionId, access, resourceScope, bundledSecretary: manifest.id === 'hbs.secretary' && this.isVerifiedBundledWorkbenchPackage(record, manifest), bundledBrowser: capability === 'browserV1' && appId === 'browser' && !!record.contentDigest && record.contentDigest === this.bundledBrowserDigest, signal: document.abort.signal, assertCurrent }
    })
  }

  readPopoverSafeModeShortcut(documentUrl: string): string | undefined {
    const url = new URL(documentUrl)
    const document = this.appDocuments.get(url.hostname + url.pathname)
    return document && !document.closing && !this.closingExtensions.has(document.extensionId) ? document.popoverSafeModeShortcut : undefined
  }

  closeAppDocument(extensionId: string, appId: string, documentUrl: string): void {
    if (!this.matchesAppDocument(documentUrl, extensionId, appId)) return
    const url = new URL(documentUrl)
    const key = `${url.hostname}${url.pathname}`
    this.retireAppDocument(key)
    for (const [appKey, documentKey] of this.appDocumentKeys) if (documentKey === key) {
      this.appDocumentKeys.delete(appKey)
      this.appTokens.delete(appKey)
    }
    if (![...this.appDocuments.keys()].some((candidate) => candidate.startsWith(`${url.hostname}/`))) this.resourceGrants.delete(url.hostname)
  }

  /** The synchronous domain operation shares the enablement admission boundary. */
  withAppContextPolicy(extensionId: string, appId: string, documentUrl: string, write: boolean,
    operation: (target: ContextPolicyTargetInput) => ContextPolicySnapshot): Promise<ContextPolicySnapshot> {
    return this.exclusive(async () => {
      this.requireInstalled(await this.registry.read(), extensionId, true)
      if (!this.matchesAppDocument(documentUrl, extensionId, appId)) throw new ExtensionOperationError('unavailable', 'This app document is no longer active.')
      const url = new URL(documentUrl)
      const document = this.appDocuments.get(`${url.hostname}${url.pathname}`)!
      if (!document.contextPolicy || !document.contextAccess || write && document.contextAccess !== 'read-write') {
        throw new ExtensionOperationError('unavailable', 'This app has not been granted the requested context capability.')
      }
      return operation(document.contextPolicy)
    })
  }

  async readAppDocumentsBinding(extensionId: string, appId: string, documentUrl: string): Promise<ExtensionDocumentsBinding> {
    return this.exclusive(async () => {
      this.requireInstalled(await this.registry.read(), extensionId, true)
      if (!this.matchesAppDocument(documentUrl, extensionId, appId)) throw new ExtensionOperationError('unavailable', 'This app document is no longer active.')
      const url = new URL(documentUrl), document = this.appDocuments.get(`${url.hostname}${url.pathname}`)
      if (!document?.documents || document.closing || this.closingExtensions.has(extensionId)) throw new ExtensionOperationError('unavailable', 'The document capability is unavailable.')
      return document.documents
    })
  }

  private appStatePath(extensionId: string, appId: string): string {
    return `data/${extensionId}/apps/${createHash('sha256').update(appId).digest('hex')}.json`
  }

  private async readAppStateDocument(extensionId: string, appId: string): Promise<Record<string, unknown> & ExtensionAppState> {
    try {
      const document = requireExtensionStorageDocument(await readExtensionJson(this.root, this.appStatePath(extensionId, appId)), 'Extension app state')
      if (!jsonObject(document.state) || (document.updatedAt !== null && typeof document.updatedAt !== 'string')) {
        throw new ExtensionOperationError('storage_invalid', 'Extension app state is invalid. Existing data has been retained.')
      }
      return { ...document, state: document.state, updatedAt: document.updatedAt }
    } catch (error) {
      if (isMissingExtensionFile(error)) return { schemaVersion: 1, state: {}, updatedAt: null }
      throw error
    }
  }

  readAppState(extensionId: string, appId: string): Promise<ExtensionAppState> {
    return this.exclusive(async () => {
      const record = this.requireInstalled(await this.registry.read(), extensionId, true)
      this.requireApp(record, appId)
      const { state, updatedAt } = await this.readAppStateDocument(extensionId, appId)
      return { state, updatedAt }
    })
  }

  private readonly appStateListeners = new Set<(event: { extensionId: string; appId: string; state: ExtensionAppState }) => void>()

  onAppStateChanged(listener: (event: { extensionId: string; appId: string; state: ExtensionAppState }) => void) {
    this.appStateListeners.add(listener)
    return () => this.appStateListeners.delete(listener)
  }

  /** Only declared widget fields may be published without an active frame. */
  updateWidgetState(extensionId: string, appId: string, patch: Readonly<Record<string, string | number | boolean | null>>) {
    return this.exclusive(async () => {
      const record = this.requireInstalled(await this.registry.read(), extensionId, true)
      const keys = new Set(parseExtensionManifest(record.manifest).contributes.widgets?.flatMap(widget => {
        const binding = widget.stateBinding
        return binding?.appId === appId ? [binding.stateKey, binding.toneKey, binding.progressKey] : []
      }))
      if (Object.entries(patch).some(([key, value]) => !keys.has(key) || !(value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)))) {
        throw new ExtensionOperationError('invalid_app_state', 'Only declared scalar widget fields may be published.')
      }
      const saved = await this.readAppStateDocument(extensionId, appId)
      return this.persistAppState(extensionId, appId, saved, { ...saved.state, ...patch })
    })
  }

  private async persistAppState(extensionId: string, appId: string, saved: ExtensionAppState, state: ExtensionAppState['state']) {
    const next = { state, updatedAt: new Date().toISOString() }
    await writeExtensionJson(this.root, this.appStatePath(extensionId, appId), { ...saved, ...next })
    for (const listener of this.appStateListeners) {
      try { listener({ extensionId, appId, state: next }) } catch (error) { console.error('[Extensions] Widget update failed:', error) }
    }
    return next
  }

  writeAppState(extensionId: string, appId: string, state: unknown, documentUrl?: string): Promise<ExtensionAppState> {
    return this.exclusive(async () => {
      const registry = await this.registry.read()
      const url = documentUrl && new URL(documentUrl)
      const doc = url ? this.appDocuments.get(url.hostname + url.pathname) : undefined
      const flush = doc?.checkpointOpen && doc.closing && doc.extensionId === extensionId && doc.appId === appId && !this.packageBlocked(extensionId)
      const record = this.requireInstalled(registry, extensionId, !flush)
      this.requireApp(record, appId)
      if (!jsonObject(state)) throw new ExtensionOperationError('invalid_app_state', 'App state must be a JSON object containing only finite numbers, strings, booleans, null, arrays and JSON objects.')
      const saved = await this.readAppStateDocument(extensionId, appId)
      return this.persistAppState(extensionId, appId, saved, state)
    })
  }

  private shellCustomizationPath(extensionId: string): string {
    return `data/${extensionId}/shell-customization.json`
  }

  private async readShellCustomizationDocument(extensionId: string): Promise<Record<string, unknown> & ExtensionShellCustomizationState> {
    try {
      const document = requireExtensionStorageDocument(
        await readExtensionJson(this.root, this.shellCustomizationPath(extensionId)),
        'Extension shell customization',
      )
      if (
        typeof document.css !== 'string'
        || document.css.includes('\0')
        || (document.sidebarSide !== null && document.sidebarSide !== 'left' && document.sidebarSide !== 'right')
        || (document.dockSide !== null && document.dockSide !== 'right' && document.dockSide !== 'bottom')
        || (document.strippedImports !== undefined && (!Number.isSafeInteger(document.strippedImports) || Number(document.strippedImports) < 0))
        || (document.updatedAt !== null && typeof document.updatedAt !== 'string')
      ) {
        throw new ExtensionOperationError('storage_invalid', 'Extension shell customization is invalid. Existing data has been retained.')
      }
      const sanitized = sanitizeExtensionCss(document.css)
      const strippedImports = typeof document.strippedImports === 'number'
        ? Math.max(document.strippedImports, sanitized.strippedImports)
        : sanitized.strippedImports
      return {
        ...document,
        css: sanitized.css,
        sidebarSide: document.sidebarSide,
        dockSide: document.dockSide,
        strippedImports,
        updatedAt: document.updatedAt,
      }
    } catch (error) {
      if (isMissingExtensionFile(error)) {
        return {
          schemaVersion: 1,
          css: '',
          sidebarSide: null,
          dockSide: null,
          strippedImports: 0,
          updatedAt: null,
        }
      }
      throw error
    }
  }

  private assertShellCustomizationAccess(
    extensionId: string,
    appId: string,
    documentUrl: string,
    write: boolean,
  ): void {
    if (!this.matchesAppDocument(documentUrl, extensionId, appId)) {
      throw new ExtensionOperationError('unavailable', 'This app document is no longer active.')
    }
    const url = new URL(documentUrl)
    const document = this.appDocuments.get(`${url.hostname}${url.pathname}`)
    const access = document?.capabilities?.shellCustomizationV1
    if (
      !document
      || document.abort.signal.aborted
      || document.closing
      || this.closingExtensions.has(extensionId)
      || !access
      || (write && access !== 'read-write')
    ) {
      throw new ExtensionOperationError('unavailable', 'This app has not been granted the requested shell customization capability.')
    }
  }

  readShellCustomization(extensionId: string, appId: string, documentUrl: string): Promise<ExtensionShellCustomizationState> {
    return this.exclusive(async () => {
      const record = this.requireInstalled(await this.registry.read(), extensionId, true)
      this.requireApp(record, appId)
      this.assertShellCustomizationAccess(extensionId, appId, documentUrl, false)
      const { css, sidebarSide, dockSide, strippedImports, updatedAt } = await this.readShellCustomizationDocument(extensionId)
      return { css, sidebarSide, dockSide, strippedImports, updatedAt }
    })
  }

  writeShellCustomization(
    extensionId: string,
    appId: string,
    documentUrl: string,
    patch: unknown,
  ): Promise<ExtensionShellCustomizationState> {
    return this.exclusive(async () => {
      const record = this.requireInstalled(await this.registry.read(), extensionId, true)
      this.requireApp(record, appId)
      this.assertShellCustomizationAccess(extensionId, appId, documentUrl, true)
      if (!isExtensionRecord(patch)) {
        throw new ExtensionOperationError('invalid_app_state', 'Shell customization patch must be an object.')
      }
      for (const key of Object.keys(patch)) {
        if (key !== 'css' && key !== 'sidebarSide' && key !== 'dockSide') {
          throw new ExtensionOperationError('invalid_app_state', `Unsupported shell customization field: ${key}.`)
        }
      }
      if (patch.css !== undefined && patch.css !== null && (typeof patch.css !== 'string' || patch.css.includes('\0'))) {
        throw new ExtensionOperationError('invalid_app_state', 'Shell customization css must be a UTF-8 string or null.')
      }
      if (patch.sidebarSide !== undefined && patch.sidebarSide !== null && patch.sidebarSide !== 'left' && patch.sidebarSide !== 'right') {
        throw new ExtensionOperationError('invalid_app_state', 'Shell customization sidebarSide must be left, right or null.')
      }
      if (patch.dockSide !== undefined && patch.dockSide !== null && patch.dockSide !== 'right' && patch.dockSide !== 'bottom') {
        throw new ExtensionOperationError('invalid_app_state', 'Shell customization dockSide must be right, bottom or null.')
      }

      const saved = await this.readShellCustomizationDocument(extensionId)
      let nextCss = saved.css
      let nextStripped = saved.strippedImports
      if (patch.css !== undefined) {
        if (patch.css === null) {
          nextCss = ''
          nextStripped = 0
        } else {
          const sanitized = sanitizeExtensionCss(patch.css)
          nextCss = sanitized.css
          nextStripped = sanitized.strippedImports
        }
      }
      const nextSidebar = patch.sidebarSide === undefined ? saved.sidebarSide : patch.sidebarSide
      const nextDock = patch.dockSide === undefined ? saved.dockSide : patch.dockSide
      const updatedAt = new Date().toISOString()
      const next: ExtensionShellCustomizationState = {
        css: nextCss,
        sidebarSide: nextSidebar,
        dockSide: nextDock,
        strippedImports: nextStripped,
        updatedAt,
      }
      await writeExtensionJson(this.root, this.shellCustomizationPath(extensionId), {
        ...saved,
        schemaVersion: 1,
        ...next,
      })
      return next
    })
  }

  readLanguagePack(extensionId: string, packId: string): Promise<ExtensionLoadedLanguagePack> {
    return this.exclusive(async () => {
      const record = this.requireInstalled(await this.registry.read(), extensionId, true)
      const manifest = parseExtensionManifest(record.manifest)
      const pack = manifest.contributes.languagePacks?.find((item) => item.id === packId)
      if (!pack) {
        throw new ExtensionOperationError('not_found', `Language pack "${packId}" was not found in this extension.`)
      }
      const packageRoot = this.packageRoot(extensionId)
      const { protectedResources } = await inspectExtensionCapabilityResources(
        packageRoot,
        undefined,
        manifest.contributes.skills?.map((skill) => skill.entry),
      )
      const readStringTable = async (relPath: string): Promise<Readonly<Record<string, string>>> => {
        if (isProtectedExtensionResource(protectedResources, relPath)) {
          throw new ExtensionOperationError('invalid_package_path', 'Language pack file cannot expose protected extension resources.')
        }
        const rawText = await readExtensionText(packageRoot, relPath)
        if (rawText.includes('\0')) {
          throw new ExtensionOperationError('invalid_manifest', `${relPath} cannot contain NUL bytes.`)
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(rawText.replace(/^\uFEFF/u, ''))
        } catch {
          throw new ExtensionOperationError('invalid_manifest', `${relPath} is not valid JSON.`)
        }
        if (!isExtensionRecord(parsed)) {
          throw new ExtensionOperationError('invalid_manifest', `${relPath} must be a JSON object of string messages.`)
        }
        const out: Record<string, string> = {}
        for (const [k, v] of Object.entries(parsed)) {
          if (k.trim() && typeof v === 'string' && !v.includes('\0')) {
            out[k] = v
          }
        }
        return out
      }

      const messages = await readStringTable(pack.messages)
      const sourceOverrides = pack.sourceOverrides ? await readStringTable(pack.sourceOverrides) : {}
      const pluginMessages: Record<string, Readonly<Record<string, string>>> = {}
      for (const [pluginKey, pluginRelPath] of Object.entries(pack.pluginMessages ?? {})) {
        try {
          pluginMessages[pluginKey] = await readStringTable(pluginRelPath)
        } catch {
          // Fault-isolated per plugin file: main UI pack continues working even if an optional plugin table fails.
        }
      }

      return {
        extensionId,
        packageId: manifest.id,
        packId: pack.id,
        label: pack.label,
        fallbackLocale: pack.fallbackLocale ?? 'en-US',
        messages,
        sourceOverrides,
        pluginMessages,
      }
    })
  }

  /**
   * Collect optional `ui/i18n/en-US.json` source tables from installed UI extensions so full
   * language-pack authoring can translate installed plugins dynamically without importing plugin
   * implementation code into the Host bundle.
   */
  collectPluginSourceMessageTables(): Promise<Readonly<Record<string, Readonly<Record<string, string>>>>> {
    return this.exclusive(async () => {
      const registry = await this.registry.read()
      const tables: Record<string, Readonly<Record<string, string>>> = {}
      for (const record of registry.installations) {
        if (!record.installed || this.packageBlocked(record.id) || this.closingExtensions.has(record.id)) continue
        let manifest: ExtensionManifestV1
        try {
          manifest = parseExtensionManifest(record.manifest)
        } catch {
          continue
        }
        const rawSlug = manifest.id.startsWith('hbs.') ? manifest.id.slice('hbs.'.length) : manifest.id
        const safeSlug = rawSlug.trim()
        if (!safeSlug || !/^[a-zA-Z0-9._-]+$/u.test(safeSlug)) continue
        try {
          const rawText = await readExtensionText(this.packageRoot(record.id), 'ui/i18n/en-US.json')
          if (rawText.includes('\0')) continue
          const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/u, ''))
          if (!isExtensionRecord(parsed)) continue
          const entries: Record<string, string> = {}
          for (const [zh, en] of Object.entries(parsed)) {
            if (zh.trim() && typeof en === 'string' && en.trim() && !en.includes('\0')) {
              entries[zh] = en
            }
          }
          if (Object.keys(entries).length > 0) {
            tables[safeSlug] = entries
          }
        } catch {
          // Fault-isolated per extension: extensions without ui/i18n/en-US.json are skipped cleanly.
        }
      }
      return tables
    })
  }

  /** Opaque grants resolve only installed package bytes; no disk path comes from the Renderer. */
  matchesAppDocument(documentUrl: string, extensionId: string, appId: string): boolean {
    try {
      const url = new URL(documentUrl)
      if (url.protocol !== `${EXTENSION_RESOURCE_SCHEME}:` || !this.resourceGrants.has(url.hostname)) return false
      const document = this.appDocuments.get(`${url.hostname}${url.pathname}`)
      return document?.extensionId === extensionId && document.appId === appId
    } catch {
      return false
    }
  }

  allowsAppNavigation(sourceUrl: string, targetUrl: string): boolean {
    try {
      const source = new URL(sourceUrl)
      const target = new URL(targetUrl)
      if (
        source.protocol !== `${EXTENSION_RESOURCE_SCHEME}:`
        || target.protocol !== source.protocol
        || target.hostname !== source.hostname
        || target.username || target.password || target.port
        || !this.resourceGrants.has(source.hostname)
      ) return false
      const relative = extensionRelativePath(decodeURIComponent(target.pathname.slice(1)))
      const grant = this.resourceGrants.get(source.hostname)!
      return this.appDocuments.has(`${target.hostname}/${relative}`) || isPublicExtensionAppResource(grant.app, grant.protectedResources, relative)
    } catch {
      return false
    }
  }

  async readResource(request: Request): Promise<Response> {
    const unavailable = (status = 404) => new Response(null, { status, headers: { 'cache-control': 'no-store' } })
    if (request.method !== 'GET' && request.method !== 'HEAD') return unavailable(405)
    let opened: Awaited<ReturnType<typeof openExtensionFile>> | undefined
    try {
      const url = new URL(request.url)
      if (url.protocol !== `${EXTENSION_RESOURCE_SCHEME}:` || url.username || url.password || url.port) return unavailable()
      const grant = this.resourceGrants.get(url.hostname)
      const iconGrant = !grant ? this.iconGrants.get(url.hostname) : undefined
      if (!grant && !iconGrant) return unavailable()
      if (url.pathname.startsWith('/__hbs-ui/')) {
        if (!this.pluginUi || grant?.app.capabilities?.uiEnvironmentV1 !== 'read' || this.closingExtensions.has(grant.extensionId)) return unavailable()
        const response = await this.pluginUi.read(url.pathname, request.method === 'HEAD')
        return response && this.resourceGrants.get(url.hostname) === grant ? response : unavailable()
      }
      if (url.pathname.startsWith('/__background/')) {
        if (!grant?.app.capabilities?.backgroundTasksV1 || this.closingExtensions.has(grant.extensionId)) return unavailable()
        const {backgroundMedia} = await import('./background-runtime')
        if (this.resourceGrants.get(url.hostname) !== grant) return unavailable()
        const [, , run, file] = url.pathname.split('/')
        const media = backgroundMedia(grant.extensionId,grant.app.id,run,file)
        if (!media) return unavailable()
        return createRangeAwareBytesResponse(request, media.bytes, mediaHeaders(media.mime))
      }
      if (url.pathname.startsWith('/__host-media/')) {
        if (!grant?.modality || this.closingExtensions.has(grant.extensionId)) return unavailable()
        const media = await grant.modality.openMedia(url.pathname.slice('/__host-media/'.length))
        opened = media
        if (this.resourceGrants.get(url.hostname) !== grant) { await opened.handle.close(); return unavailable() }
        return await createRangeAwareFileResponse(request, opened, mediaHeaders(media.mime), media.signal)
      }
      if (url.pathname.startsWith('/__file-lease/')) {
        if (!grant?.fileLeases || this.closingExtensions.has(grant.extensionId)) return unavailable()
        const file = await grant.fileLeases.open(url.pathname.slice('/__file-lease/'.length), url.searchParams.get('lease'))
        opened = file
        if (this.resourceGrants.get(url.hostname) !== grant || file.signal.aborted) { await file.handle.close(); return unavailable() }
        return await createRangeAwareFileResponse(request, opened, mediaHeaders(file.mime), file.signal)
      }
      if (url.pathname.startsWith('/__slot-asset/')) {
        const leaseKey = JSON.stringify([url.pathname, url.searchParams.get('slot')])
        const lease = grant?.slotAssets?.get(leaseKey)
        if (!grant || !lease || lease.nonce !== url.searchParams.get('lease') || this.closingExtensions.has(grant.extensionId)) return unavailable()
        const { openWorkspaceAsset } = await import('./extension-workspace-files')
        opened = await openWorkspaceAsset(this, grant.extensionId, lease)
        if (this.resourceGrants.get(url.hostname) !== grant || grant.slotAssets?.get(leaseKey) !== lease) { await opened.handle.close(); return unavailable() }
        return await createRangeAwareFileResponse(request, opened, mediaHeaders(MIME_TYPES[path.extname(lease.relative).toLowerCase()] ?? 'application/octet-stream'), lease.lifetime.signal)
      }
      const relative = extensionRelativePath(decodeURIComponent(url.pathname.slice(1)))
      if (iconGrant) {
        if (!iconGrant.iconPaths.includes(relative) || this.closingExtensions.has(iconGrant.extensionId)) return unavailable()
        opened = await openExtensionFile(iconGrant.packageRoot, relative)
        if (this.iconGrants.get(url.hostname) !== iconGrant || this.closingExtensions.has(iconGrant.extensionId)) {
          await opened.handle.close()
          opened = undefined
          return unavailable()
        }
        const headers = {
          'content-type': MIME_TYPES[path.extname(relative).toLowerCase()] ?? 'application/octet-stream',
          'content-length': String(opened.size),
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        }
        return await createRangeAwareFileResponse(request, opened, headers)
      }
      if (!grant) return unavailable()
      const prepared = this.appDocuments.get(`${url.hostname}/${relative}`)
      if (prepared) {
        return new Response(request.method === 'HEAD' ? null : prepared.body, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
            'content-security-policy': prepared.policy,
            'x-content-type-options': 'nosniff',
          },
        })
      }
      if (relative.startsWith('__plugin-data/')) {
        if (!relative.startsWith('__plugin-data/media/') || this.closingExtensions.has(grant.extensionId)) return unavailable()
        const name = safeMediaName(relative.slice('__plugin-data/media/'.length)), mime = mediaMime(name)
        if ((!grant.media && !grant.snapshotFiles?.has(name)) || !mime) return unavailable()
        opened = await openPluginMedia(this.root, grant.extensionId, name)
        if (this.resourceGrants.get(url.hostname) !== grant) { await opened.handle.close(); return unavailable() }
        return await createRangeAwareFileResponse(request, opened, mediaHeaders(mime))
      }
      if (!isPublicExtensionAppResource(grant.app, grant.protectedResources, relative)) return unavailable()
      opened = await openExtensionFile(grant.packageRoot, relative)
      if (this.resourceGrants.get(url.hostname) !== grant) {
        await opened.handle.close()
        opened = undefined
        return unavailable()
      }
      if (grant.initialContext && relative === grant.app.entry) {
        const html = await opened.handle.readFile('utf8')
        await opened.handle.close()
        opened = undefined
        if (this.resourceGrants.get(url.hostname) !== grant) return unavailable()
        const data = JSON.stringify(grant.initialContext).replace(/</gu, '\\u003c')
        const body = html + `<script>window.postMessage({channel:'hbs:app-context',context:${data}},'*')</script>`
        return new Response(request.method === 'HEAD' ? null : body, { headers: { 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': appContentSecurityPolicy(url.hostname) + '; sandbox allow-scripts', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } })
      }
      const headers = {
        'content-type': MIME_TYPES[path.extname(relative).toLowerCase()] ?? 'application/octet-stream',
        'content-length': String(opened.size),
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
        'x-content-type-options': 'nosniff',
        'content-security-policy': appContentSecurityPolicy(url.hostname) + (grant.parentKey ? '; sandbox allow-scripts' : ''),
      }
      return await createRangeAwareFileResponse(request, opened, headers)
    } catch {
      await opened?.handle.close()
      return unavailable()
    }
  }

  private async resolveMediaPreviewResource(input: {
    extensionId: string
    documentKey: string
    docToken: string
    doc: { closing?: boolean; abort: AbortController }
    grant: ResourceGrant
    raw: Record<string, unknown>
    assertCurrent: () => void
  }): Promise<{ url: string; mimeType: string; byteLength: number } | { base64: string; mimeType: string; byteLength: number }> {
    const { extensionId, documentKey, docToken, doc, grant, raw, assertCurrent } = input
    const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : ''
    const mode = raw.mode === 'bytes' || raw.mode === 'media-url' ? raw.mode : null
    const displayName = typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : undefined
    const mimeTypeHint = typeof raw.mimeTypeHint === 'string' && raw.mimeTypeHint.trim()
      ? raw.mimeTypeHint.trim().split(';')[0]!.trim()
      : undefined
    if (!rawUrl || !mode) {
      throw new ExtensionOperationError('unavailable', 'Invalid media preview resource request.')
    }

    if (parseWorkbenchMediaUrl(rawUrl) !== null) {
      const opened = await openIssuedWorkbenchMediaPreview(rawUrl)
      if (!opened) {
        throw new ExtensionOperationError('not_found', 'Media preview expired or unavailable.')
      }
      try {
        assertCurrent()
        if (mode === 'media-url') {
          return { url: rawUrl, mimeType: opened.mimeType, byteLength: opened.byteLength }
        }
        if (opened.byteLength > CHAT_USER_TURN_FILE_MAX_BYTES) {
          throw new ExtensionOperationError('unavailable', 'Media resource exceeds maximum readable preview size.')
        }
        const buffer = Buffer.alloc(opened.byteLength)
        let offset = 0
        while (offset < opened.byteLength) {
          const read = readSync(opened.descriptor, buffer, offset, opened.byteLength - offset, offset)
          if (read <= 0) break
          offset += read
        }
        const bytes = offset === opened.byteLength ? buffer : buffer.subarray(0, offset)
        return {
          base64: bytes.toString('base64'),
          mimeType: opened.mimeType || mimeTypeHint || 'application/octet-stream',
          byteLength: bytes.byteLength,
        }
      } finally {
        try { closeSync(opened.descriptor) } catch { /* already closed */ }
      }
    }

    let targetUrl: URL
    try {
      targetUrl = new URL(rawUrl)
    } catch {
      throw new ExtensionOperationError('unavailable', 'Invalid media preview URL.')
    }
    if (
      targetUrl.protocol !== `${EXTENSION_RESOURCE_SCHEME}:`
      || targetUrl.hostname !== docToken
      || targetUrl.username
      || targetUrl.password
      || targetUrl.port
    ) {
      throw new ExtensionOperationError('unavailable', 'Media preview URL does not belong to this app document.')
    }
    if (targetUrl.pathname.startsWith('/.hbs-app/') || this.appDocuments.has(`${targetUrl.hostname}${targetUrl.pathname}`)) {
      throw new ExtensionOperationError('unavailable', 'App wrapper documents cannot be read as media resources.')
    }

    let opened: { handle: Awaited<ReturnType<typeof openExtensionFile>>['handle']; size: bigint; absolutePath: string } | undefined
    let resolvedMime = mimeTypeHint ?? 'application/octet-stream'
    let leaseSignal: AbortSignal | undefined
    try {
      if (targetUrl.pathname.startsWith('/__host-media/')) {
        if (!grant.modality || this.closingExtensions.has(grant.extensionId)) {
          throw new ExtensionOperationError('not_found', 'Host media lease is unavailable.')
        }
        const media = await grant.modality.openMedia(targetUrl.pathname.slice('/__host-media/'.length))
        opened = media
        resolvedMime = media.mime || resolvedMime
        leaseSignal = media.signal
      } else if (targetUrl.pathname.startsWith('/__slot-asset/')) {
        const leaseKey = JSON.stringify([targetUrl.pathname, targetUrl.searchParams.get('slot')])
        const lease = grant.slotAssets?.get(leaseKey)
        if (!lease || lease.nonce !== targetUrl.searchParams.get('lease') || this.closingExtensions.has(grant.extensionId)) {
          throw new ExtensionOperationError('not_found', 'Workspace slot asset lease is unavailable.')
        }
        const { openWorkspaceAsset } = await import('./extension-workspace-files')
        opened = await openWorkspaceAsset(this, grant.extensionId, lease)
        const ext = path.extname(lease.relative).toLowerCase()
        resolvedMime = MIME_TYPES[ext]?.split(';')[0] ?? inferPreviewMimeTypeFromPath(lease.relative) ?? resolvedMime
        leaseSignal = lease.lifetime.signal
      } else if (targetUrl.pathname.startsWith('/__file-lease/')) {
        if (!grant.fileLeases || this.closingExtensions.has(grant.extensionId)) {
          throw new ExtensionOperationError('not_found', 'File lease is unavailable.')
        }
        const leased = await grant.fileLeases.open(
          targetUrl.pathname.slice('/__file-lease/'.length),
          targetUrl.searchParams.get('lease'),
        )
        opened = leased
        resolvedMime = leased.mime || resolvedMime
        leaseSignal = leased.signal
      } else {
        const relative = extensionRelativePath(decodeURIComponent(targetUrl.pathname.slice(1)))
        if (this.appDocuments.has(`${targetUrl.hostname}/${relative}`)) {
          throw new ExtensionOperationError('unavailable', 'App wrapper documents cannot be read as media resources.')
        }
        if (relative.startsWith('__plugin-data/')) {
          if (!relative.startsWith('__plugin-data/media/') || this.closingExtensions.has(grant.extensionId)) {
            throw new ExtensionOperationError('not_found', 'Plugin media is unavailable.')
          }
          const name = safeMediaName(relative.slice('__plugin-data/media/'.length))
          const mime = mediaMime(name)
          if ((!grant.media && !grant.snapshotFiles?.has(name)) || !mime) {
            throw new ExtensionOperationError('not_found', 'Plugin media is unavailable.')
          }
          opened = await openPluginMedia(this.root, grant.extensionId, name)
          resolvedMime = mime
        } else {
          if (!isPublicExtensionAppResource(grant.app, grant.protectedResources, relative)) {
            throw new ExtensionOperationError('not_found', 'Extension resource is not publicly accessible.')
          }
          opened = await openExtensionFile(grant.packageRoot, relative)
          const ext = path.extname(relative).toLowerCase()
          resolvedMime = MIME_TYPES[ext]?.split(';')[0] ?? inferPreviewMimeTypeFromPath(relative) ?? resolvedMime
        }
      }

      assertCurrent()
      if (this.resourceGrants.get(docToken) !== grant || leaseSignal?.aborted) {
        throw new ExtensionOperationError('unavailable', 'Media resource grant expired.')
      }

      if (mode === 'media-url') {
        const isCurrent = () => (
          !doc.closing
          && !doc.abort.signal.aborted
          && !this.closingExtensions.has(extensionId)
          && this.appDocuments.get(documentKey) === doc
          && this.resourceGrants.get(docToken) === grant
          && !leaseSignal?.aborted
        )
        const previewUrl = issueWorkbenchMediaPreviewUrl({
          descriptor: opened.handle.fd,
          absolutePath: opened.absolutePath,
          displayName: displayName ?? path.basename(opened.absolutePath),
          mimeType: resolvedMime,
          isCurrent,
        })
        return { url: previewUrl, mimeType: resolvedMime, byteLength: Number(opened.size) }
      }

      if (opened.size > BigInt(CHAT_USER_TURN_FILE_MAX_BYTES)) {
        throw new ExtensionOperationError('unavailable', 'Media resource exceeds maximum readable preview size.')
      }
      const bytes = await opened.handle.readFile()
      assertCurrent()
      return {
        base64: bytes.toString('base64'),
        mimeType: resolvedMime,
        byteLength: bytes.byteLength,
      }
    } finally {
      await opened?.handle.close()
    }
  }
}
