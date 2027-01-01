// SPDX-License-Identifier: MPL-2.0
import { decodeAppCloseResult } from './extension-close-result'
import type { ExtensionDocumentsBinding } from '../../services/extensions/extension-manager'
import { installSecretaryHandler } from './secretary-handler'
import { liveDocumentSignal } from '../runtime/live-video-grant'
import { getMainTranslator } from '../../i18n/main-locale'
import {
  currentPluginManagementService,
  type RemoteUpdateObservedProbe,
} from '../../services/extensions/plugin-management'
import {
  configureChromeDevtoolsMcp,
  installCatalogStdioExtension,
  updateReviewedLaunchers,
  readChromeDevtoolsMcpStatus,
  testChromeDevtoolsMcpConnection,
} from '../../services/extensions/catalog-mcp-install'
import { currentServiceConfigurationService } from '../../services/config/service-configuration'
import { marketplaceModeration } from '../../services/extensions/marketplace-moderation'
import {
  configureMarketDecisions,
  getActiveMarketplaceCatalogEntries,
  getMarketplaceCatalogService,
} from '../../services/extensions/marketplace-catalog-service'
import {
  ExtensionRemoteUpdateScheduler,
  installExtensionRemoteUpdateScheduler,
} from '../../services/extensions/extension-remote-update-scheduler'
import { matchesShortcut } from '@shared/commands/workbenchKeyBindings'
import { parsePluginManagementRequest, type PluginManagementResult } from '@shared/contracts/pluginManagement'
import { findCatalogEntryById } from '@shared/extensions/pluginMarketplaceCatalog'
import { readDiscoveryPreferences } from '@shared/extensions/pluginDiscovery'
import { loadConfig, updateConfig } from '../../services/config/config-store'
import { readPluginInstallScope } from '@shared/extensions/pluginInstallScope'
import { bindMarketplaceServers } from '../../services/extensions/marketplace-bindings'
import { capabilityView } from '../../services/extensions/capability-registry'
import { createMarketplaceRepairService } from '../../services/extensions/marketplace-repairs'
import { dialog, ipcMain, protocol, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  EXTENSION_CHANNELS,
  EXTENSION_RESOURCE_SCHEME,
  type ChromeDevtoolsMcpStatus,
  type ExtensionInstallResult,
  type ExtensionRemoteUpdateCheckResult,
  type ExtensionRemoteUpdatesSnapshot,
  type ExtensionUpdatePolicy,
  type ExtensionUpdateResult,
  type ExtensionSourceAssociationResult,
  type ExtensionResult,
  type InstalledExtension,
} from '@shared/extensions/extensionContracts'
import type { PluginMarketplaceCatalogSnapshot } from '@shared/extensions/pluginMarketplaceCatalogSchema'
import { getExtensionManager } from '../../services/extensions/extension-manager-instance'
import { ExtensionDevWatcher } from '../../services/extensions/extension-dev-watcher'
import { installExtensionFrameNavigationGuard } from '../../services/extensions/extension-frame-navigation'
import { ExtensionOperationError, isExtensionRecord } from '../../services/extensions/extension-manifest'
import { extractPackageArchive } from '../../services/extensions/package-source'
import {
  hasDirectPluginManifest,
  resolvePluginPackageDirectory,
} from '../../services/extensions/plugin-package-source'
import { prepareSkillPackage, SkillSelectionRequired } from '../../services/assets/skill-package-source'
import { assertHostPinnedMainFrame, isHostPinnedAppUrl, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { BUILTIN_MODULE_CHANNELS, isBuiltinModuleId } from '@shared/extensions/builtinModules'
import { getBuiltinModuleManager } from '../../services/extensions/builtin-module-manager'
import { conversationContextPolicy } from '../../services/harness/context/conversation-context-policy'
import { contextPolicyResult, decodeContextPolicyChange } from '../chat/context/conversation-context-policy-handler'
import { resolveExtensionWorkbenchTarget } from './extension-workbench-target'
import { getExtensionWorkbenchDomain } from '../../services/extensions/extension-workbench-domain'
import { pluginProposalDatabase } from '../../services/extensions/plugin-proposal-database'
import { documentsResult, getDocumentsEditingService } from '../workspace/documents-handler'
import { decodeDocumentsRequest, decodeDocumentsModelSelection } from '../workspace/documents-request'
import type { DocumentsEditingService } from '../../services/workspace/documents/documents-editing-service'

import { notifyExtensionInventoryChanged } from '../../services/extensions/extension-inventory-notification'

function inputRecord(value: unknown): Record<string, unknown> {
  if (!isExtensionRecord(value)) throw new ExtensionOperationError('unavailable', 'The extension request is invalid.')
  return value
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new ExtensionOperationError('not_found', 'The extension target was not found.')
  return value
}

function sanitizeExtensionErrorMessage(error: unknown): string {
  const raw = error instanceof Error
    ? error.message.trim()
    : typeof error === 'string'
      ? error.trim()
      : ''
  if (!raw) return '扩展操作未能完成，现有数据已保留。'
  if (
    raw === 'skill_source_invalid'
    || raw === 'skill_source_repository_invalid'
    || raw === 'skill_source_url_invalid'
    || raw === 'skill_source_ref_invalid'
    || raw === 'skill_source_subdirectory_invalid'
    || raw === 'plugin_management_invalid'
  ) {
    return '扩展或技能来源地址格式无效，请检查仓库、URL 或子目录路径。'
  }
  if (raw === 'skill_source_http_404') {
    return '远程扩展仓库、分支或归档地址不存在（HTTP 404）。'
  }
  const httpMatch = raw.match(/^skill_source_http_(\d+)$/u)
  if (httpMatch) {
    return `拉取远程扩展归档失败（HTTP ${httpMatch[1]}）。`
  }
  if (raw === 'skill_source_redirect_blocked' || raw === 'skill_source_redirect_limit') {
    return '远程扩展归档重定向受阻或重定向次数过多。'
  }
  if (raw === 'skill_source_too_large' || raw === 'skill_archive_too_large') {
    return '扩展压缩包体积超出限制。'
  }
  if (raw.startsWith('skill_archive_')) {
    return '压缩包格式无效或包含越界/不受支持的路径条目。'
  }
  if (raw === 'skill_package_not_found') {
    return '目标路径下未找到可安装的扩展清单或技能文件（SKILL.md）。'
  }
  return raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+@)/giu, '$1[REDACTED]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|AKIA[A-Z0-9]{12,})\b/gu, '[REDACTED]')
    .replace(/\b(token|api[_-]?key|secret|password|passwd)=([^\s&]+)/giu, '$1=[REDACTED]')
}

const BENIGN_TRANSIENT_WORKBENCH_ERROR_CODES = new Set([
  'browser_document_changed',
  'browser_page_changed',
  'browser_capture_page_changed',
  'browser_snapshot_page_changed',
  'browser_original_page_closed',
  'browser_navigation_interrupted',
  'browser_private_login_waiting_user',
  'browser_page_not_visible',
])

function isBenignTransientWorkbenchError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true
  const raw = error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : ''
  return BENIGN_TRANSIENT_WORKBENCH_ERROR_CODES.has(raw)
}

function failure(error: unknown): ExtensionResult<never> {
  if (error instanceof ExtensionOperationError) return { ok: false, error: { code: error.code, message: error.message } }
  if (!isBenignTransientWorkbenchError(error)) {
    console.error('[extensions] Host operation failed:', error)
  }
  return { ok: false, error: { code: 'unavailable', message: sanitizeExtensionErrorMessage(error) } }
}

/** Management requests are for the Host-pinned app only, never extension frames. */
export function registerExtensionsHandlers(
  windowGetter: () => BrowserWindow | null,
  location: HostPinnedAppLocation,
  documentsService?: DocumentsEditingService,
  trayChanged?: () => void,
) {
  const frameGuards = new WeakMap<Electron.WebContents, ReturnType<typeof installExtensionFrameNavigationGuard>>()
  const observedPages = new WeakSet<AbortSignal>()
  const unavailableContents = new WeakSet<Electron.WebContents>()
  const manager = getExtensionManager
  manager().onAdvancedChanged?.(event => {
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) win.webContents.send(EXTENSION_CHANNELS.workbenchChanged, event)
  })
  manager().onAppStateChanged(event => {
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) {
      win.webContents.send(EXTENSION_CHANNELS.appStateChanged, event)
    }
  })
  const documents = () => documentsService ?? getDocumentsEditingService()
  const pendingCloses = new Map<string, { senderId: number; resolve: (pending: unknown) => void }>()
  const assertSender = (event: IpcMainInvokeEvent) => {
    try {
      assertHostPinnedMainFrame(event, windowGetter, location)
    } catch {
      throw new ExtensionOperationError('untrusted_sender', 'Extension management is available only to the trusted HBS application.')
    }
  }
  const changed = async () => {
    await notifyExtensionInventoryChanged(windowGetter, location)
    const snapshot = await manager().list().catch(() => null)
    if (snapshot) devWatcher.reconcile(snapshot.extensions)
  }
  const sendToPinnedWindow = (channel: string, payload: unknown) => {
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) {
      win.webContents.send(channel, payload)
    }
  }
  manager().onBackgroundChanged?.(() => sendToPinnedWindow(EXTENSION_CHANNELS.backgroundTasksChanged, null))
  const marketplaceCatalog = getMarketplaceCatalogService()
  const applyDecisions = async () => {
    sendToPinnedWindow(EXTENSION_CHANNELS.marketplaceChanged, marketplaceCatalog.getSnapshot())
    if (!marketplaceModeration.active) return
    const results = await Promise.allSettled([
      manager().disableRevokedPackages(),
      currentServiceConfigurationService()?.disableRevokedMarketConnections() ?? Promise.resolve([]),
    ])
    const disabled = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    if (results.some(result => result.status === 'rejected')) console.warn('[marketplace] Some decisions remain pending')
    if (disabled.length) {
      sendToPinnedWindow(EXTENSION_CHANNELS.notice, {
        type: 'warning', message: '插件市场已撤销信任，已停用 ' + disabled.join('、') + '。已保留本地配置和数据。',
      })
      await changed()
    }
  }
  configureMarketDecisions(applyDecisions)
  if (marketplaceModeration.active) void applyDecisions().catch(() => console.warn('[marketplace] Pending local decisions'))
  let syncingLaunchers = false
  const syncLaunchers = async () => {
    if (syncingLaunchers || marketplaceCatalog.getSnapshot().origin === 'bundled') return
    syncingLaunchers = true
    try {
      await marketplaceModeration.refresh()
      const updated = await updateReviewedLaunchers(manager())
      if (!updated.length) return
      await changed()
      sendToPinnedWindow(EXTENSION_CHANNELS.notice, { type: 'info', message: '已更新市场启动包 ' + updated.join('、') })
    } catch { console.warn('[marketplace] Could not synchronize reviewed launchers') }
    finally { syncingLaunchers = false }
  }
  marketplaceCatalog.subscribe(() => {
    sendToPinnedWindow(EXTENSION_CHANNELS.marketplaceChanged, marketplaceCatalog.getSnapshot())
    void syncLaunchers()
  })
  const remoteUpdateScheduler = new ExtensionRemoteUpdateScheduler({
    manager,
    pluginManagement: currentPluginManagementService,
    onAutoUpdated: notices => {
      if (notices.length === 0) return
      const summaryText = notices.length === 1
        ? `已自动更新插件 ${notices[0]!.name} 至 v${notices[0]!.version}。`
        : `已自动更新 ${notices.length} 个插件：${notices.map(item => `${item.name} (v${item.version})`).join('、')}。`
      sendToPinnedWindow(EXTENSION_CHANNELS.notice, { type: 'info', message: summaryText })
    },
    onError: (extensionId, error) => {
      const message = error instanceof Error ? error.message : String(error)
      console.debug(`[extensions] background remote update check skipped for ${extensionId}: ${message}`)
    },
  })
  installExtensionRemoteUpdateScheduler(remoteUpdateScheduler)
  remoteUpdateScheduler.subscribe(snapshot => {
    sendToPinnedWindow(EXTENSION_CHANNELS.remoteUpdatesChanged, snapshot)
  })
  const devWatcher = new ExtensionDevWatcher({
    manager,
    onReloaded: async () => {
      await notifyExtensionInventoryChanged(windowGetter, location)
    },
  })
  void manager().list().then(snapshot => {
    devWatcher.reconcile(snapshot.extensions)
    remoteUpdateScheduler.reconcileInstalled(snapshot.extensions)
  }).catch(() => undefined)
  const assertAppDocument = (input: Record<string, unknown>) => {
    if (input.documentUrl === undefined) return
    const contents = windowGetter()?.webContents
    if (
      typeof input.documentUrl !== 'string'
      || !manager().matchesAppDocument(input.documentUrl, identifier(input.extensionId), identifier(input.appId))
      || !contents
      || !frameGuards.get(contents)?.isCurrentDocument(input.documentUrl)
    ) throw new ExtensionOperationError('unavailable', 'This extension app document is no longer active.')
  }
  const settle = async (documentUrl: string, binding: ExtensionDocumentsBinding | undefined, options?: { forceOnFailure?: boolean }) => {
    const service = binding ? documents() : undefined
    if (binding) service!.beginClose(binding.bindingId, binding.holder)
    const requestId = randomUUID()
    const forceOnFailure = options?.forceOnFailure === true
    const timeoutMs = forceOnFailure ? 5_000 : 30_000
    try {
      const win = windowGetter()
      let receipt: unknown = binding ? { pending: [] } : undefined
      if (win && !win.isDestroyed() && !unavailableContents.has(win.webContents) && frameGuards.get(win.webContents)?.isCurrentDocument(documentUrl)) {
        receipt = await new Promise<unknown>((resolve, reject) => {
          // A non-responsive frame does not get mistaken for a saved document.
          const timer = setTimeout(() => { pendingCloses.delete(requestId); reject(new Error('Document close did not finish; the installed app and Host drafts are retained.')) }, timeoutMs)
          pendingCloses.set(requestId, { senderId: win.webContents.id,
            resolve: value => { clearTimeout(timer); pendingCloses.delete(requestId); resolve(value) } })
          win.webContents.send(EXTENSION_CHANNELS.prepareClose, { requestId, documentUrl })
        })
      }
      if (!binding && receipt === undefined) return
      const drafts = decodeAppCloseResult(receipt, !!binding)
      if (!binding) {
        return { commit: () => {}, cancel: () => {
          if (win && !win.isDestroyed() && !unavailableContents.has(win.webContents)) win.webContents.send(EXTENSION_CHANNELS.prepareClose, { requestId, documentUrl, cancelled: true })
        } }
      }
      const result = await service!.close(binding.bindingId, binding.holder, drafts, { retainBinding: true })
      if (result.recovery && win && !win.isDestroyed() && !unavailableContents.has(win.webContents)) win.webContents.send(EXTENSION_CHANNELS.notice, {
        type: result.saved ? 'info' : 'error', message: result.saved ? '未提交输入已保留为文档恢复草稿，下次打开后可继续。' : '部分文档尚未落盘；草稿和冲突状态已保留，请重新打开后处理。',
      })
      return {
        commit: () => service!.finishClose(binding.bindingId, binding.holder),
        cancel: () => {
          service!.cancelClose(binding.bindingId, binding.holder)
          if (win && !win.isDestroyed() && !unavailableContents.has(win.webContents)) {
            win.webContents.send(EXTENSION_CHANNELS.prepareClose, { requestId, documentUrl, cancelled: true })
          }
        },
      }
    } catch (error) {
      const win = windowGetter()
      if (forceOnFailure || !win || win.isDestroyed() || unavailableContents.has(win.webContents)) {
        if (binding) service!.abandon(binding.bindingId, binding.holder)
        if (forceOnFailure) {
          if (win && !win.isDestroyed() && !unavailableContents.has(win.webContents)) {
            win.webContents.send(EXTENSION_CHANNELS.notice, {
              type: 'info',
              message: '插件视图未响应关闭检查，已强制停用/卸载并保留宿主侧草稿。',
            })
          }
          return
        }
      } else {
        if (binding) service!.cancelClose(binding.bindingId, binding.holder)
        win.webContents.send(EXTENSION_CHANNELS.prepareClose, { requestId, documentUrl, cancelled: true })
      }
      throw error
    }
  }
  manager().setAppDocumentSettler(settle, (url, options) => settle(url, undefined, options))
  ipcMain.handle(EXTENSION_CHANNELS.finishClose, (event, value: unknown) => {
    assertSender(event)
    const input = inputRecord(value), pending = pendingCloses.get(identifier(input.requestId))
    if (pending?.senderId === event.sender.id) pending.resolve(input)
  })
  const register = <T>(channel: string, operation: (event: IpcMainInvokeEvent, payload: unknown) => Promise<T>) => {
    ipcMain.handle(channel, async (event, payload: unknown): Promise<ExtensionResult<T>> => {
      try {
        assertSender(event)
        return { ok: true, value: await operation(event, payload) }
      } catch (error) {
        return failure(error)
      }
    })
  }

  register(BUILTIN_MODULE_CHANNELS.read, async () => getBuiltinModuleManager().read())
  register(BUILTIN_MODULE_CHANNELS.setEnabled, async (_event, payload) => {
    const input = inputRecord(payload)
    if (!isBuiltinModuleId(input.moduleId) || typeof input.enabled !== 'boolean') throw new ExtensionOperationError('unavailable', '内建模块设置无效。')
    const snapshot = await getBuiltinModuleManager().setEnabled(input.moduleId, input.enabled)
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) {
      win.webContents.send(BUILTIN_MODULE_CHANNELS.changed, snapshot)
    }
    return snapshot
  })
  register(EXTENSION_CHANNELS.installFromSource, async (event, payload) => {
    const raw = inputRecord(payload)
    const wrapped = 'source' in raw && raw.source !== undefined && typeof raw.kind !== 'string'
    const request = parsePluginManagementRequest({
      action: 'install',
      source: wrapped ? raw.source : payload,
      ...(wrapped && raw.plugin !== undefined ? { plugin: raw.plugin } : {}),
    })
    if (request.action !== 'install' || !('source' in request) || request.source.kind === 'local') throw new ExtensionOperationError('unavailable', '请选择远程扩展来源。')
    const service = currentPluginManagementService()
    if (!service) throw new ExtensionOperationError('unavailable', '扩展安装服务尚未就绪。')
    const catalogId = wrapped && raw.catalogId !== undefined ? identifier(raw.catalogId) : undefined
    return service.execute(request, { sessionId: '', invocationId: randomUUID(), assertCurrent: () => assertSender(event),
      ...(catalogId ? { catalogInstallId: catalogId } : {}),
      approve: async () => ({ approved: true }), assertLocalRead: () => { throw new Error('remote_install_local_source_unavailable') },
    })
  })
  register(EXTENSION_CHANNELS.installCatalogMcp, async (_event, payload): Promise<PluginManagementResult> => {
    const raw = inputRecord(payload)
    const catalogId = typeof raw.catalogId === 'string' ? raw.catalogId.trim() : ''
    await marketplaceModeration.refresh()
    const entry = catalogId ? findCatalogEntryById(catalogId, getActiveMarketplaceCatalogEntries()) : undefined
    if (!entry) {
      throw new ExtensionOperationError('unavailable', '未找到可用的标准 MCP 目录项。')
    }
    return installCatalogStdioExtension({ entry, manager, changed })
  })
  register(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, async (_event, payload): Promise<ChromeDevtoolsMcpStatus> => {
    const raw = inputRecord(payload)
    if (raw.action === 'status') {
      return readChromeDevtoolsMcpStatus({ manager })
    }
    if (raw.action === 'test') {
      return testChromeDevtoolsMcpConnection({ manager })
    }
    if (raw.action === 'configure') {
      if (raw.mode !== 'autoConnect' && raw.mode !== 'isolated' && raw.mode !== 'browserUrl') {
        throw new ExtensionOperationError('invalid_manifest', '不支持的 Chrome DevTools MCP 连接模式。')
      }
      if (raw.browserUrl !== undefined && typeof raw.browserUrl !== 'string') {
        throw new ExtensionOperationError('invalid_manifest', '仅允许本机回环调试地址（http://127.0.0.1:<端口> 或 http://localhost:<端口>）。')
      }
      if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
        throw new ExtensionOperationError('unavailable', 'Extension enabled state must be a boolean.')
      }
      return configureChromeDevtoolsMcp({
        mode: raw.mode,
        browserUrl: raw.browserUrl,
        enabled: raw.enabled,
        manager,
        changed,
      })
    }
    throw new ExtensionOperationError('unavailable', 'The extension request is invalid.')
  })
  const beginRemoteUpdate = (extensionId: string, phase: 'checking' | 'preparing') => {
    const operation = remoteUpdateScheduler.beginUpdate(extensionId, phase)
    if (!operation) throw new ExtensionOperationError('unavailable', '该插件正在检查或更新，请稍候。')
    return operation
  }
  register(EXTENSION_CHANNELS.updateFromSource, async (event, payload) => {
    const raw = inputRecord(payload)
    const request = parsePluginManagementRequest({
      action: 'update',
      installationId: raw.extensionId,
      ...(raw.ref !== undefined ? { ref: raw.ref } : {}),
      ...(raw.localChanges !== undefined ? { localChanges: raw.localChanges } : {}),
    })
    const service = currentPluginManagementService()
    if (!service) throw new ExtensionOperationError('unavailable', '扩展安装服务尚未就绪。')
    const operation = beginRemoteUpdate(identifier(raw.extensionId), 'preparing')
    let invalidate = false
    try {
      const result = await service.execute(request, {
        sessionId: '', invocationId: randomUUID(), assertCurrent: () => assertSender(event),
        approve: async () => {
          operation.installing()
          return { approved: true }
        },
        assertLocalRead: () => { throw new Error('remote_update_local_source_unavailable') },
      })
      invalidate = result.status === 'completed' || !!result.saved || result.message === 'plugin_installation_changed_since_review'
      return result
    } finally {
      operation.finish(invalidate)
    }
  })
  register(EXTENSION_CHANNELS.checkRemoteUpdate, async (event, payload): Promise<ExtensionRemoteUpdateCheckResult> => {
    const raw = inputRecord(payload)
    const extensionId = identifier(raw.extensionId)
    const ref = typeof raw.ref === 'string' && raw.ref.trim() ? raw.ref.trim() : undefined
    const allowAutoApply = raw.allowAutoApply === true
    const service = currentPluginManagementService()
    if (!service) throw new ExtensionOperationError('unavailable', '扩展更新检查服务尚未就绪。')
    const operation = beginRemoteUpdate(extensionId, 'checking')
    try {
      const currentExt = (await manager().list().catch(() => null))?.extensions.find(item => item.id === extensionId)
      let observed: RemoteUpdateObservedProbe | undefined
      await marketplaceModeration.refresh()
      assertSender(event)
      const result = await service.checkRemoteUpdate(
        {
          installationId: extensionId,
          ...(ref ? { ref } : {}),
          allowAutoApply,
          onApplying: operation.installing,
          probe: remoteUpdateScheduler.getProbeHint(extensionId),
          onProbeObserved: meta => {
            observed = meta
          },
        },
        {
          sessionId: '',
          invocationId: randomUUID(),
          assertCurrent: () => assertSender(event),
          approve: async () => ({ approved: true }),
          assertLocalRead: () => { throw new Error('remote_update_local_source_unavailable') },
        },
      )
      remoteUpdateScheduler.recordManualCheck(result, observed, currentExt?.name, currentExt?.version)
      return result
    } finally {
      operation.finish()
    }
  })
  const repairMarketplace = createMarketplaceRepairService({
    service: currentPluginManagementService, view: capabilityView, entries: getActiveMarketplaceCatalogEntries,
    permission: (revision, allowed) => {
      const raw = loadConfig(['pluginRepairPermissions']).pluginRepairPermissions
      const current = isExtensionRecord(raw) ? raw : {}
      if (allowed !== undefined) {
        const next = { ...current }
        if (allowed) next[revision] = true
        else delete next[revision]
        updateConfig({ pluginRepairPermissions: next })
      }
      return allowed ?? current[revision] === true
    },
  })
  register(EXTENSION_CHANNELS.marketplaceRepair, (event, raw) => repairMarketplace(raw, () => assertSender(event)))
  register(EXTENSION_CHANNELS.marketplacePreferences, async (_event, payload: unknown) => {
    if (payload === undefined) return readDiscoveryPreferences(loadConfig(['pluginDiscovery']).pluginDiscovery)
    const preferences = readDiscoveryPreferences(payload, true)
    updateConfig(current => ({
      pluginDiscovery: { ...(isExtensionRecord(current.pluginDiscovery) ? current.pluginDiscovery : {}), ...preferences },
    }))
    if (preferences.autoSync) marketplaceCatalog.startAutomaticChecks()
    else marketplaceCatalog.stopAutomaticChecks()
    return preferences
  })
  register(EXTENSION_CHANNELS.marketplaceBind, async (_event, payload: unknown) => {
    const raw = inputRecord(payload)
    const scope = readPluginInstallScope(raw.scope)
    if (!Array.isArray(raw.serverIds) || !raw.serverIds.every(id => typeof id === 'string' && id)
      || (scope.kind !== 'global' && scope.kind !== 'profile' && scope.kind !== 'surface')) throw new Error('plugin_install_scope_invalid')
    bindMarketplaceServers(raw.serverIds, scope, raw.remove === true)
  })
  register(EXTENSION_CHANNELS.marketplaceRead, async (): Promise<PluginMarketplaceCatalogSnapshot> => {
    return getMarketplaceCatalogService().getSnapshot()
  })
  register(EXTENSION_CHANNELS.marketplaceRefresh, async (): Promise<PluginMarketplaceCatalogSnapshot> => {
    await Promise.all([marketplaceModeration.refresh(), marketplaceCatalog.refresh({ force: true })])
    return marketplaceCatalog.getSnapshot()
  })
  register(EXTENSION_CHANNELS.remoteUpdatesRead, async (): Promise<ExtensionRemoteUpdatesSnapshot> => {
    return remoteUpdateScheduler.getSnapshot()
  })
  register(EXTENSION_CHANNELS.remoteUpdatesCheckAll, async (): Promise<ExtensionRemoteUpdatesSnapshot> => {
    return remoteUpdateScheduler.checkAll({ force: true, trigger: 'manual' })
  })
  register(EXTENSION_CHANNELS.setUpdatePreferences, async (_event, payload): Promise<InstalledExtension> => {
    const raw = inputRecord(payload)
    const extensionId = identifier(raw.extensionId)
    const updatePolicy = raw.updatePolicy !== undefined ? (raw.updatePolicy as ExtensionUpdatePolicy) : undefined
    const devAutoReload = raw.devAutoReload !== undefined ? (raw.devAutoReload as boolean) : undefined
    const updated = await manager().setUpdatePreferences(extensionId, {
      ...(updatePolicy !== undefined ? { updatePolicy } : {}),
      ...(devAutoReload !== undefined ? { devAutoReload } : {}),
    })
    await changed()
    return updated
  })
  register(EXTENSION_CHANNELS.list, async () => manager().list())
  register(EXTENSION_CHANNELS.readDoc, async (_event, payload) => {
    const raw = inputRecord(payload)
    const extensionId = identifier(raw.extensionId)
    const docId = typeof raw.docId === 'string' && raw.docId.trim() ? raw.docId.trim() : undefined
    const locale = typeof raw.locale === 'string' && raw.locale.trim() ? raw.locale.trim() : undefined
    return manager().readExtensionDoc(extensionId, { docId, locale })
  })
  register(EXTENSION_CHANNELS.installFromPicker, async (event): Promise<Extract<ExtensionInstallResult, { ok: true }>['value']> => {
    const win = windowGetter()
    if (!win || win.isDestroyed()) throw new ExtensionOperationError('unavailable', 'The HBS window is unavailable.')
    const t = getMainTranslator()
    const selection = await dialog.showOpenDialog(win, {
      title: t('electronUi.dialogSelectExtensionDir'),
      buttonLabel: t('electronUi.dialogInstallExtensionBtn'),
      properties: ['openDirectory'],
    })
    assertSender(event)
    if (selection.canceled || selection.filePaths.length === 0) return { status: 'cancelled' }
    const pickedPath = selection.filePaths[0]
    const resolved = await resolvePluginPackageDirectory(pickedPath, {
      preferredName: path.basename(pickedPath),
    })
    const extension = await manager().installDirectory(resolved.directory, {
      ...(resolved.fallbackVersion ? { fallbackVersion: resolved.fallbackVersion } : {}),
    })
    await changed()
    return { status: 'installed', extension }
  })
  register(EXTENSION_CHANNELS.installFromDroppedPath, async (event, payload): Promise<Extract<ExtensionInstallResult, { ok: true }>['value']> => {
    const input = inputRecord(payload)
    const rawPath = typeof input.path === 'string' ? input.path.trim() : ''
    if (!rawPath || !path.isAbsolute(rawPath)) {
      throw new ExtensionOperationError('invalid_package_path', '无法读取拖入的本地包路径。')
    }
    let canonicalPath: string
    let stats: fs.Stats
    try {
      canonicalPath = await fs.promises.realpath(rawPath)
      stats = await fs.promises.stat(canonicalPath)
    } catch {
      throw new ExtensionOperationError('invalid_package_path', '拖入的本地目录或压缩包不存在。')
    }
    const hasRegularFile = async (dir: string, relativeFile: string): Promise<boolean> => {
      try {
        const fileStats = await fs.promises.lstat(path.join(dir, relativeFile))
        return fileStats.isFile() && !fileStats.isSymbolicLink()
      } catch {
        return false
      }
    }
    const installFromPreparedRoot = async (
      targetDir: string,
      sourceIdentityPath: string,
      isDirectoryDrop: boolean,
    ): Promise<InstalledExtension> => {
      const resolved = await resolvePluginPackageDirectory(targetDir, {
        preferredName: path.basename(sourceIdentityPath, '.zip'),
      })
      const effectiveDir = resolved.directory
      const effectiveSourceIdentity = resolved.subdirectory && isDirectoryDrop
        ? effectiveDir
        : sourceIdentityPath
      if (
        (await hasDirectPluginManifest(effectiveDir))
        || resolved.subdirectory !== undefined
        || (await hasRegularFile(effectiveDir, 'mcp.json'))
        || (await hasRegularFile(effectiveDir, '.mcp.json'))
      ) {
        return manager().installDirectory(effectiveDir, {
          sourceIdentityOverride: effectiveSourceIdentity,
          ...(resolved.fallbackVersion ? { fallbackVersion: resolved.fallbackVersion } : {}),
        })
      }
      const hasSkillRoot = await hasRegularFile(effectiveDir, 'SKILL.md')
      let hasSkillSubdir = false
      if (!hasSkillRoot) {
        try {
          const skillsStats = await fs.promises.lstat(path.join(effectiveDir, 'skills'))
          hasSkillSubdir = skillsStats.isDirectory() && !skillsStats.isSymbolicLink()
        } catch {
          hasSkillSubdir = false
        }
      }
      if (hasSkillRoot || hasSkillSubdir) {
        const stagingRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hbs-skill-drop-'))
        try {
          const prepared = await prepareSkillPackage({
            source: { kind: 'local', path: effectiveDir },
            stagingRoot,
          })
          try {
            const normalizedIdentityBase = process.platform === 'win32' ? effectiveSourceIdentity.toLowerCase() : effectiveSourceIdentity
            const identity = createHash('sha256')
              .update(JSON.stringify(['local', normalizedIdentityBase, prepared.origin.selectedPath]))
              .digest('hex')
            const origin = {
              ...prepared.origin,
              source: { kind: 'local' as const, path: effectiveSourceIdentity },
              identity,
            }
            return await manager().installSkillPackage(prepared.directory, {
              origin,
              contentDigest: prepared.contentDigest,
              assertCurrent: () => assertSender(event),
            })
          } finally {
            await prepared.cleanup()
          }
        } catch (error) {
          if (error instanceof ExtensionOperationError) throw error
          if (error instanceof SkillSelectionRequired) {
            return await manager().installDirectory(effectiveDir, { sourceIdentityOverride: effectiveSourceIdentity })
          }
          throw new ExtensionOperationError('invalid_manifest', error instanceof Error ? error.message : String(error))
        } finally {
          await fs.promises.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
        }
      }
      return manager().installDirectory(effectiveDir, { sourceIdentityOverride: effectiveSourceIdentity })
    }

    if (stats.isDirectory()) {
      const extension = await installFromPreparedRoot(canonicalPath, canonicalPath, true)
      await changed()
      return { status: 'installed', extension }
    }
    if (stats.isFile() && /\.zip$/iu.test(canonicalPath)) {
      const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hbs-ext-drop-'))
      try {
        const bytes = new Uint8Array(await fs.promises.readFile(canonicalPath))
        const extractedRoot = await extractPackageArchive(bytes, path.join(tempRoot, 'archive'))
        const extension = await installFromPreparedRoot(extractedRoot, canonicalPath, false)
        await changed()
        return { status: 'installed', extension }
      } catch (error) {
        if (error instanceof ExtensionOperationError) throw error
        throw new ExtensionOperationError(
          'invalid_manifest',
          error instanceof Error && error.message.startsWith('skill_archive_')
            ? '压缩包格式无效或包含不受支持的符号链接。'
            : error instanceof Error ? error.message : String(error),
        )
      } finally {
        await fs.promises.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    throw new ExtensionOperationError('invalid_package_path', '请拖入扩展/技能目录或 .zip 压缩包。')
  })
  register(EXTENSION_CHANNELS.updateFromPicker, async (event, payload): Promise<Extract<ExtensionUpdateResult, { ok: true }>['value']> => {
    const extensionId = identifier(inputRecord(payload).extensionId)
    const extension = (await manager().list()).extensions.find(entry => entry.id === extensionId)
    if (!extension) throw new ExtensionOperationError('not_found', 'The installed extension was not found.')
    const win = windowGetter()
    if (!win || win.isDestroyed()) throw new ExtensionOperationError('unavailable', 'The HBS window is unavailable.')
    const t = getMainTranslator()
    const selection = await dialog.showOpenDialog(win, {
      title: t('electronUi.dialogUpdateExtensionTitle', { name: extension.name }), buttonLabel: t('electronUi.dialogUpdateExtensionBtn'), properties: ['openDirectory'],
      ...(extension.sourceDirectory ? { defaultPath: extension.sourceDirectory } : {}),
    })
    assertSender(event)
    if (selection.canceled || selection.filePaths.length === 0) return { status: 'cancelled' }
    try {
      return { status: 'updated', extension: await manager().updateDirectory(extensionId, selection.filePaths[0]) }
    } finally {
      // A failed update can still have closed old views and restored the previous package.
      await changed()
    }
  })
  register(EXTENSION_CHANNELS.associateSourceFromPicker, async (event, payload): Promise<Extract<ExtensionSourceAssociationResult, { ok: true }>['value']> => {
    const extensionId = identifier(inputRecord(payload).extensionId)
    const snapshot = await manager().list()
    const extension = [...snapshot.extensions, ...snapshot.retained ?? []].find(entry => entry.id === extensionId)
    if (!extension) throw new ExtensionOperationError('not_found', 'The retained extension identity was not found.')
    const win = windowGetter()
    if (!win || win.isDestroyed()) throw new ExtensionOperationError('unavailable', 'The HBS window is unavailable.')
    const t = getMainTranslator()
    const selection = await dialog.showOpenDialog(win, {
      title: t('electronUi.dialogAssociateSourceTitle', { name: extension.name, packageId: extension.packageId }),
      buttonLabel: t('electronUi.dialogAssociateSourceBtn'), properties: ['openDirectory'],
    })
    assertSender(event)
    if (selection.canceled || selection.filePaths.length === 0) return { status: 'cancelled' }
    await manager().associateSourceDirectory(extensionId, selection.filePaths[0])
    await changed()
    return { status: 'associated', snapshot: await manager().list() }
  })
  register(EXTENSION_CHANNELS.openSourceDirectory, async (_event, payload): Promise<Readonly<{ path: string }>> => {
    const extensionId = identifier(inputRecord(payload).extensionId)
    const extension = (await manager().list()).extensions.find(entry => entry.id === extensionId)
    if (!extension) throw new ExtensionOperationError('not_found', 'The installed extension was not found.')
    const rawPath = extension.pluginOrigin?.source.kind === 'local'
      ? extension.pluginOrigin.source.path
      : extension.sourceDirectory
    if (!rawPath) throw new ExtensionOperationError('invalid_package_path', '该扩展没有关联本地源码目录。')
    let canonicalPath: string
    let isArchiveFile = false
    try {
      canonicalPath = fs.realpathSync.native(rawPath)
      const stats = fs.statSync(canonicalPath)
      if (!stats.isDirectory() && !stats.isFile()) {
        throw new ExtensionOperationError('invalid_package_path', '源码目录不存在或不是有效的本地目录。')
      }
      isArchiveFile = stats.isFile()
    } catch (error) {
      if (error instanceof ExtensionOperationError) throw error
      throw new ExtensionOperationError('invalid_package_path', '源码目录已移动或不存在。')
    }
    if (isArchiveFile) {
      shell.showItemInFolder(canonicalPath)
      return { path: canonicalPath }
    }
    const openError = await shell.openPath(canonicalPath)
    if (openError) throw new ExtensionOperationError('unavailable', openError)
    return { path: canonicalPath }
  })
  register(EXTENSION_CHANNELS.setEnabled, async (_event, payload) => {
    const input = inputRecord(payload)
    if (typeof input.enabled !== 'boolean') throw new ExtensionOperationError('unavailable', 'Extension enabled state must be a boolean.')
    const result = await manager().setEnabled(identifier(input.extensionId), input.enabled)
    await changed()
    return result
  })
  register(EXTENSION_CHANNELS.uninstall, async (_event, payload) => {
    try {
      const input = inputRecord(payload)
      if (input.keepData !== undefined && typeof input.keepData !== 'boolean') throw new ExtensionOperationError('unavailable', 'keepData must be a boolean.')
      return await manager().uninstall(identifier(input.extensionId), { keepData: input.keepData as boolean | undefined, assertCurrent() {} })
    } finally {
      // Uninstall may have revoked an app before package cleanup failed.
      await changed()
    }
  })
  register(EXTENSION_CHANNELS.clearData, async (_event, payload) => {
    try { return await manager().clearData(identifier(inputRecord(payload).extensionId)) }
    finally { await changed() }
  })
  const secretaryIntent = installSecretaryHandler(() => {
    const win = windowGetter()
    return win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location) ? win : null
  }, trayChanged)
  register(EXTENSION_CHANNELS.secretaryIntent, async (_event, payload) => secretaryIntent(payload))
  register(EXTENSION_CHANNELS.readAppDocument, async (event, payload) => {
    const input = inputRecord(payload)
    const contents = event.sender
    const page = liveDocumentSignal(contents)
    unavailableContents.delete(contents)
    if (!frameGuards.has(contents)) {
      frameGuards.set(contents, installExtensionFrameNavigationGuard(contents, (source, target) => manager().allowsAppNavigation(source, target), (source, input) => {
        const binding = manager().readPopoverSafeModeShortcut(source)
        if (!binding || !matchesShortcut({ key: input.key, ctrlKey: input.control, metaKey: input.meta, altKey: input.alt, shiftKey: input.shift }, binding)
          || windowGetter()?.webContents !== contents || !isHostPinnedAppUrl(contents.getURL(), location)) return false
        contents.send(EXTENSION_CHANNELS.popoverSafeMode, source)
        return true
      }, (parent, child) => manager().acceptsChildNavigation(parent, child)))
    }
    // Frame guards follow WebContents. App grants only survive their owning document.
    if (!observedPages.has(page)) {
      observedPages.add(page)
      page.addEventListener('abort', () => {
        unavailableContents.add(contents)
        for (const pending of [...pendingCloses.values()]) if (pending.senderId === contents.id) pending.resolve({ pending: [] })
        void manager().retireAppDocuments(page).catch(error => console.error('[Extensions] App document recovery retained:', error))
      }, { once: true })
    }
    const extensionId = identifier(input.extensionId), appId = identifier(input.appId)
    const app = (await manager().list()).extensions.find(item => item.id === extensionId && item.enabled)?.contributes.apps.find(item => item.id === appId)
    page.throwIfAborted()
    const holder = `extension:${randomUUID()}`
    const workbench = input.workbenchTarget === undefined ? undefined : resolveExtensionWorkbenchTarget(input.workbenchTarget)
    const binding = typeof input.documentsBindingId === 'string' && app?.capabilities?.documentsV1
      ? documents().bind(input.documentsBindingId, `frontend:${event.sender.id}`, holder, app.capabilities.documentsV1, JSON.stringify([extensionId, appId])) : null
    try {
      const document = await manager().readAppDocument(extensionId, appId, {
      ownerPage: page,
      ...(input.instanceId === undefined ? {} : { instanceId: identifier(input.instanceId) }),
      ...(typeof input.popoverSafeModeShortcut === 'string' ? { popoverSafeModeShortcut: input.popoverSafeModeShortcut } : {}),
      ...(workbench ? { workbench: workbench.context, assertWorkbenchCurrent: workbench.assertCurrent } : {}),
      ...(binding ? { documents: { ...binding, holder } } : {}),
      ...(input.contextBindingId === undefined ? {} : { contextPolicy: { ...conversationContextPolicy.resolveBinding(event.sender.id, identifier(input.contextBindingId)), followSessionModel: true } }),
      })
      try {
        // Normal settlement already released the holder. Forced retirement may skip it.
        page.throwIfAborted()
        if (binding) manager().onAppDocumentClosed(document.url, () => documents().abandon(binding.bindingId, holder))
        if (document.capabilities?.actionProposalsV1) {
          const {subscribeExtensionDecisions}=await import('../../services/secretary/secretary-extension-events')
          page.throwIfAborted()
          const current=()=>manager().matchesAppDocument(document.url,extensionId,appId)
          const stop=subscribeExtensionDecisions(pluginProposalDatabase(),extensionId,value=>{
            if(!current()) return false
            assertSender(event)
            event.sender.send(EXTENSION_CHANNELS.workbenchChanged,{documentUrl:document.url,capability:'actionProposalsV1',value})
            return false
          })
          manager().onAppDocumentClosed(document.url,stop)
        }
        for (const capability of ['browserV1', 'terminalV1', 'gitReviewV1', 'assistantHubV1'] as const) {
          if (!document.capabilities?.[capability]) continue
          const domain = getExtensionWorkbenchDomain(capability)
          const scope = await manager().readAppWorkbenchScope(extensionId, appId, document.url, capability)
          page.throwIfAborted()
          const release = domain.subscribe?.(scope, value => {
            try {
              scope.assertCurrent()
              assertSender(event)
              event.sender.send(EXTENSION_CHANNELS.workbenchChanged, { documentUrl: document.url, capability, value })
            } catch { /* The owner has revoked this document or its target. */ }
          })
          if (release) { scope.signal.addEventListener('abort', release, { once: true }); if (scope.signal.aborted) release() }
        }
        return document
      } catch (error) { manager().closeAppDocument(extensionId, appId, document.url); throw error }
    } catch (error) {
      if (binding) documents().abandon(binding.bindingId, holder)
      throw error
    }
  })
  register(EXTENSION_CHANNELS.grantDroppedFileLeases, async (event, payload) => {
    const input = inputRecord(payload)
    const current = () => { assertSender(event); assertAppDocument(input) }
    current()
    return manager().grantDroppedFileLeases(identifier(input.extensionId), identifier(input.appId), identifier(input.documentUrl), input.paths, current)
  })
  register(EXTENSION_CHANNELS.businessCapabilities, async (_event, payload) => {
    const { manageCapabilities } = await import('../../services/extensions/capability-management')
    return manageCapabilities(payload)
  })
  register(EXTENSION_CHANNELS.personalAutomation, async (event, payload) => {
    const { managePersonalAutomation } = await import('../../services/extensions/personal-automation')
    return managePersonalAutomation(payload, () => assertSender(event))
  })
  register(EXTENSION_CHANNELS.backgroundTasks, async (_event, payload) => {
    const { manageBackgroundTasks } = await import('../../services/extensions/background-runtime')
    return manageBackgroundTasks(payload)
  })
  register(EXTENSION_CHANNELS.advancedRequest, async (event, payload) => {
    const input = inputRecord(payload)
    const current = () => { assertSender(event); assertAppDocument(input) }
    current()
    return manager().advancedRequest(identifier(input.extensionId), identifier(input.appId), identifier(input.documentUrl), input.request, input.environment, current)
  })
  register(EXTENSION_CHANNELS.workbenchRequest, async (_event, payload) => {
    const input = inputRecord(payload)
    assertAppDocument(input)
    const capability = input.capability
    if (capability !== 'browserV1' && capability !== 'terminalV1' && capability !== 'gitReviewV1' && capability !== 'assistantHubV1') throw new ExtensionOperationError('unsupported_contribution', 'Unsupported workbench capability.')
    const scope = await manager().readAppWorkbenchScope(identifier(input.extensionId), identifier(input.appId), identifier(input.documentUrl), capability)
    const domain = getExtensionWorkbenchDomain(capability)
    scope.assertCurrent()
    const value = await domain.request(scope, input.request)
    scope.assertCurrent()
    return value
  })
  ipcMain.handle(EXTENSION_CHANNELS.closeAppDocument, async (event, payload: unknown) => {
    assertSender(event)
    const input = inputRecord(payload)
    await manager().settleAppDocument(identifier(input.documentUrl))
    manager().closeAppDocument(identifier(input.extensionId), identifier(input.appId), identifier(input.documentUrl))
  })
  ipcMain.handle(EXTENSION_CHANNELS.documentsRequest, (event, payload: unknown) => documentsResult(async () => {
    assertSender(event)
    const input = inputRecord(payload); assertAppDocument(input)
    const binding = await manager().readAppDocumentsBinding(identifier(input.extensionId), identifier(input.appId), identifier(input.documentUrl))
    return documents().request(binding.bindingId, binding.holder, decodeDocumentsRequest(input.request), decodeDocumentsModelSelection(input.selection))
  }))
  for (const channel of [EXTENSION_CHANNELS.readContextPolicy, EXTENSION_CHANNELS.updateContextPolicy]) {
    ipcMain.handle(channel, async (event, payload: unknown) => {
      try {
        assertSender(event)
        const input = inputRecord(payload)
        const documentUrl = identifier(input.documentUrl)
        const write = channel === EXTENSION_CHANNELS.updateContextPolicy
        return { ok: true, value: await manager().withAppContextPolicy(identifier(input.extensionId), identifier(input.appId), documentUrl, write, (target) => {
          assertAppDocument(input)
          return write ? conversationContextPolicy.update({ ...target, ...decodeContextPolicyChange(input.change) }) : conversationContextPolicy.read(target)
        }) }
      } catch (error) { return contextPolicyResult(() => { throw error }) }
    })
  }
  register(EXTENSION_CHANNELS.updateSetting, async (_event, payload) => {
    const input = inputRecord(payload)
    const result = await manager().updateSetting(identifier(input.extensionId), identifier(input.settingId), input.value)
    await changed()
    return result
  })
  register(EXTENSION_CHANNELS.setHookTrust, async (event, payload) => {
    const input = inputRecord(payload)
    if (typeof input.trusted !== 'boolean' || typeof input.generation !== 'number'
      || !Number.isSafeInteger(input.generation) || input.generation < 0) {
      throw new ExtensionOperationError('unavailable', 'Invalid command hook trust request.')
    }
    const result = await manager().setHookTrust({
      extensionId: identifier(input.extensionId), hookId: identifier(input.hookId), commandDigest: identifier(input.commandDigest),
      generation: input.generation, trusted: input.trusted,
    }, () => assertSender(event))
    await changed()
    return result
  })
  register(EXTENSION_CHANNELS.readAppState, async (_event, payload) => {
    const input = inputRecord(payload)
    assertAppDocument(input)
    return manager().readAppState(identifier(input.extensionId), identifier(input.appId))
  })
  register(EXTENSION_CHANNELS.writeAppState, async (_event, payload) => {
    const input = inputRecord(payload)
    assertAppDocument(input)
    const extensionId = identifier(input.extensionId)
    const appId = identifier(input.appId)
    return manager().writeAppState(extensionId, appId, input.state, typeof input.documentUrl === 'string' ? input.documentUrl : undefined)
  })
  register(EXTENSION_CHANNELS.readShellCustomization, async (_event, payload) => {
    const input = inputRecord(payload)
    const documentUrl = identifier(input.documentUrl)
    assertAppDocument(input)
    return manager().readShellCustomization(identifier(input.extensionId), identifier(input.appId), documentUrl)
  })
  register(EXTENSION_CHANNELS.updateShellCustomization, async (_event, payload) => {
    const input = inputRecord(payload)
    const extensionId = identifier(input.extensionId)
    const appId = identifier(input.appId)
    const documentUrl = identifier(input.documentUrl)
    assertAppDocument(input)
    const saved = await manager().writeShellCustomization(extensionId, appId, documentUrl, input.patch)
    const snapshot = await manager().list()
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) {
      win.webContents.send(EXTENSION_CHANNELS.changed, snapshot)
      win.webContents.send(EXTENSION_CHANNELS.shellCustomizationChanged, { extensionId, state: saved })
    }
    return saved
  })
  register(EXTENSION_CHANNELS.readLanguagePack, async (_event, payload) => {
    const input = inputRecord(payload)
    return manager().readLanguagePack(identifier(input.extensionId), identifier(input.packId))
  })
  protocol.handle(EXTENSION_RESOURCE_SCHEME, (request) => manager().readResource(request))
  return secretaryIntent.shutdown
}
