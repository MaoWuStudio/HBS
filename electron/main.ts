// SPDX-License-Identifier: MPL-2.0
import { PRODUCT_BOOTSTRAP_CHANGED_CHANNEL, type ProductBootstrapState, type ResolvedThemePreset } from '@shared/app/productBootstrap'
import { EXTENSION_RESOURCE_SCHEME } from '@shared/extensions/extensionContracts'
import { findBuiltinThemeContribution } from '@shared/settings/builtinThemes'
import { GEN_UI_RESOURCE_SCHEME } from '@shared/chat/chatUiArtifactDelivery'
import { ensureLocaleMessagesLoaded, resolveBaseAppLocale } from '@shared/i18n/core'
import { getMainLocale, getMainTranslator } from './i18n/main-locale'
import { WORKBENCH_MEDIA_SCHEME } from '@shared/workspace/mediaPreview'
import { WORKTREE_CHANNELS } from '@shared/workspace/worktreeManagement'
import { CHAT_COMPOSER_DRAFT_READY_CHANNEL, CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL, CHAT_COMPOSER_DRAFT_FLUSH_RESULT_CHANNEL, CHAT_COMPOSER_DRAFT_DELETED_CHANNEL } from '@shared/chat/chatComposerDraft'
import { createMainShutdown } from './main/main-shutdown'
import { commitAppShutdown } from './services/config/app-shutdown-activity'
import { ComposerDraftCloseCoordinator } from './services/session-operations/composer-draft-close-coordinator'
import { VIDEO_RECEIPTS } from '@shared/chat/videoReceipts'
import { app, BrowserWindow, crashReporter, dialog, ipcMain, Menu, MenuItem, nativeImage, nativeTheme, powerMonitor, protocol, safeStorage, screen, session, shell } from 'electron'
import { fitMainWindow } from './main/main-window-bounds'
import { createWindowPlatform } from './main/window-platform'
import { initializeOwnerOnlySecretStoreEncryption } from './services/persistence/owner-only-secret-store'
import { mkdirSync, writeFileSync } from 'fs'
import path from 'path'
import {
  APP_ICON_ASSET,
  applyWindowsWindowBrandDetails,
  ensureWindowsToastAppIdentity,
  resolveAppUserModelId,
  resolveExistingBrandAssetPath,
  resolveWindowBrandAssetCandidates,
} from './main/brand-assets'
import {
  formatHostStartupDiagnosticBanner,
  resolveHostAppBuildInfo,
} from './main/app-build-info'
import { cancelAgentHooksShutdown, registerAgentHooksHandlers, shutdownAgentHooksHandlers } from './ipc/agents/agent-hooks-handler'
import { registerAgentUsageHandlers, shutdownAgentUsageHandlers } from './ipc/agents/agent-usage-handler'
import { registerAppResourcesHandlers } from './ipc/system/app-resources-handler'
import { registerAppUpdateHandlers } from './ipc/system/app-update-handler'
import { registerAssetHandlers } from './ipc/system/asset-handler'
import { AppUpdateService } from './services/config/app-update-service'
import { windowsVersionInstallation } from './services/config/windows-version-update'
import { createApplicationPlatform } from './main/application-platform'
import { homedir } from 'node:os'
import { CompanionService, bindBrowserCompanion } from './services/browser/companion/companion-service'
import { CompanionRegistry } from './services/browser/companion/companion-registry'
import { BROWSER_PARTITION, getBrowserWorkbenchHost, sanitizeBrowserUserAgent } from './services/browser/browser-workbench-service'
import { registerBrowserWorkbenchHandlers } from './ipc/browser/browser-workbench-handler'
import { registerComputerUseHandlers, shutdownComputerUseHandlers } from './ipc/runtime/computer-use-handler'
import { registerChatContextResetHandlers } from './ipc/chat/context/chat-context-reset-handler'
import {
  CHAT_RUNTIME_INITIALIZATION_ERROR_CODE,
  loadChatHandler,
  markChatProxyHandlersUnavailable,
  registerChatProxyHandlers,
  shutdownChatProxyHandlers,
  warmChatProxyHandlers,
} from './ipc/chat/providers/chat-proxy-handler'
import {
  initializeSessionRuntimeCacheLifecycle,
  shutdownSessionRuntimeCacheLifecycle,
} from './services/chat/history/chat-session-runtime-cache-lifecycle'
import { registerClarificationRequestHandlers } from './ipc/chat/permissions/clarification-request-handler'
import { registerCliHandlers, triggerStartupDetection } from './ipc/providers/cli-handler'
import { registerHbsPermissionHandlers } from './ipc/runtime/permission-handler'
import { registerConfigHandlers } from './ipc/system/config-handler'
import { registerContextCompactionCommandHandlers } from './ipc/chat/context/context-compaction-command-handler'
import { registerConversationContextPolicyHandlers } from './ipc/chat/context/conversation-context-policy-handler'
import { registerDbHandlers, shutdownDb } from './ipc/system/db-handler'
import { registerDocumentsHandlers } from './ipc/workspace/documents-handler'
import { registerExtensionsHandlers } from './ipc/extensions/extensions-handler'
import { getMarketplaceCatalogService } from './services/extensions/marketplace-catalog-service'
import { readDiscoveryPreferences } from '@shared/extensions/pluginDiscovery'
import { currentExtensionRemoteUpdateScheduler } from './services/extensions/extension-remote-update-scheduler'
import { registerGenUiHandlers } from './ipc/gen-ui/gen-ui-handler'
import { cleanupDeletedSessionsGenUiData } from './services/gen-ui/gen-ui-state-store'
import { registerFileBatchHandlers } from './ipc/workspace/file-batch-handler'
import {
  assertHostPinnedMainFrame,
  createHostPinnedAppLocation,
  installHostPinnedTopLevelNavigationGuard,
  installHostPagePermissions,
  shouldOpenExternalFromHostPinnedApp,
} from './ipc/runtime/host-pinned-app-trust'
import { registerMcpHandlers } from './ipc/extensions/mcp-handler'
import { registerModelHandlers } from './ipc/providers/model-handler'
import { registerNotificationHandlers } from './ipc/system/notification-handler'
import { registerPlanHandlers } from './ipc/agents/plan-handler'
import { createMainOwnedPlanMutationAuthorityPort } from './services/workspace/plans/plan-mutation-authority-composition'
import { registerProviderQuotaHandlers } from './ipc/providers/provider-quota-handler'
import {
  registerRuntimeCapabilityHandlers,
  shutdownRuntimeCapabilityHandlers,
} from './ipc/runtime/runtime-capability-handler'
import { registerRuntimeContextAuditHandlers } from './ipc/runtime/runtime-context-audit-handler'
import { registerRuntimeEventLedgerHandlers } from './ipc/runtime/runtime-event-ledger-handler'
import { registerSessionHistoryRewindHandlers } from './ipc/chat/history/session-history-rewind-handler'
import { registerSettingsHandlers } from './ipc/system/settings-handler'
import { registerServiceConfigurationHandlers } from './ipc/providers/service-configuration-handler'
import { registerSkillManagementService } from './services/host/skill-management'
import { hostEnvironment } from './services/host/platform-composition'
import { registerStorageHandlers } from './ipc/system/storage-handler'
import { registerDiagnosticHandlers, saveStartupDiagnostics } from './ipc/system/diagnostics-handler'
import { recordDiagnostic, startDiagnosticJournal } from './services/harness/runtime-events/diagnostic-journal'
import { registerTerminalWorkbenchHandlers } from './ipc/runtime/terminal-workbench-handler'
import { registerTrashHandlers } from './ipc/system/trash-handler'
import { registerUserProfileHandlers } from './ipc/system/user-profile-handler'
import { registerInstructionPredictionHandlers } from './ipc/agents/instruction-prediction-handler'
import { registerAuxiliaryRoutingHandlers } from './ipc/agents/auxiliary-routing-handler'
import { registerLiveIsland } from './main/live-dynamic-island'
import { bindLiveDesktop } from './main/live-desktop-bindings'
import { registerVoiceHandlers, shutdownVoiceHandlers } from './ipc/runtime/voice-handler'
import { bindLiveMediaWindow } from './ipc/runtime/live-video-grant'
import { invalidateLiveWatchRenderer, shutdownLiveWatches } from './services/voice/live-watch'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  createMainOwnedWorkspaceSidecarAuthorityHost,
} from './services/workspace/files/workspace-filesystem-authority-composition'
import { registerWorkspaceHandlers } from './ipc/workspace/workspace-handler'
import { installMainWorktreeManagement } from './ipc/workspace/worktree-management-composition'
import { applyMainAppearance } from './main/main-appearance'
import { archiveWorkbenchDatabaseFiles, recoverDatabaseStartupFailure } from './main/main-database-recovery'
import { createMainProcessLogger } from './main/main-process-log'
import { createHbsPermissionConfirmationWindowHost } from './main/main-permission-confirmation-window'
import { createMainHbsPermissionDialogs } from './main/main-permission-dialogs'
import { createFloatingAssistantController } from './main/main-floating-assistant'
import { createMainTrayController } from './main/main-tray-controller'
import { createMainWindowRendererRecovery, loadMainWindowDocument } from './main/main-window-document-loader'
import { ensureWindowsMarkdownOpenWithAssociation } from './main/windows-markdown-file-association'
import { ExternalFileOpenHost } from './services/app-resources/external-file-open-host'
import { ProductLinkHost } from './services/app-resources/product-link-host'
import {
  flushLastSessionWrites,
  inspectHbsNewSessionPermissionModePersistence,
  loadAppUpdatePreferences,
  clearResetSessionHistoryConfigPointers,
  loadConfig,
  loadLocalePreference,
  loadMainWindowPreferences,
  loadStartupHardwareAcceleration,
  loadProductBootstrap,
  persistHbsNewSessionPermissionMode,
  updateAppUpdatePreferences,
  updateProductBootstrap
} from './services/config/config-store'
import { getBuiltinModuleManager } from './services/extensions/builtin-module-manager'
import { installInitialWorkbenchPackages } from './services/extensions/bundled-workbench-packages'
import { reconcileLegacyCatalogStdioExtensions } from './services/extensions/catalog-mcp-install'
import { getExtensionManager, shutdownExtensionLiveCalls } from './services/extensions/extension-manager-instance'
import { notifySecretarySitesChanged } from './services/secretary/secretary-runtime'
import { contextCompactionCommandService } from './services/harness/compaction/context-compaction-command-service'
import { createDirectApiHostToolRuntimeHost } from './services/harness/runtime-control/direct-api-host-tool-runtime-host'
import {
  initializeRuntimeDurableExecutionControlPlane,
  shutdownRuntimeDurableExecutionControlPlane,
} from './services/harness/runtime-control/runtime-durable-execution-control-plane'
import { clearSharedRuntimeServices } from './services/harness/runtime-control/runtime-host'
import { installRuntimeLocaleGuardHostPorts } from './services/harness/runtime-control/runtime-locale-guard'
import { getRuntimeEventLedgerStore } from './services/harness/runtime-events/runtime-event-ledger-store'
import {
  attachRuntimeProcessErrorDiagnosticHandlers,
  attachRuntimeProcessWindowDiagnosticHandlers,
  initializeRuntimeProcessDiagnostics,
  recordRuntimeProcessDiagnostic,
} from './services/harness/runtime-events/runtime-process-diagnostic-store'
import { resolveAppStorageBaseDir } from './services/persistence/app-storage-paths'
import { registerHostPrivateMutationRoot } from './services/sandbox/filesystem/host-authorized-file-mutation'
import { installProjectMemoryStorageRoot } from './services/workspace/project-memory'
import { ensureRegisteredWindowsGitOnProcessPath } from './services/workspace/registry/windows-registered-git'
import { ensureBundledWindowsPowerShellOnProcessPath } from './services/tools/runtime-command/bundled-powershell'
import { flushInstructionPredictionStore, installInstructionPredictionStorageRoot } from './services/prediction/instruction-prediction-store'
import {
  getSessionById,
  hasInitializedDatabase,
  resolveDatabasePath,
} from './services/persistence/database/app-database'
import {
  isPreReleaseWorkbenchError,
} from './services/persistence/database/workbench-schema'
import { formatWindowsCommandLine } from './services/providers/cli/process-utils'
import { installDirectApiHostToolRuntimePort } from './services/providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { subscribeSessionPermanentDeletion } from './services/session-operations/session-deletion'
import { projectConfirmedWorkspaceReviewerModeFromMetadata } from './services/tools/permissions/session-permission-profile-state'
import { loadHbsTrustedPermissionProfileCatalog } from './services/tools/permissions/trusted-permission-profile-catalog'
import { installHbsTrustedPermissionProfileCatalog } from './services/tools/permissions/trusted-permission-profile-catalog-host'
import { stopAllMcpServers } from './services/tools/mcp/mcp-server-lifecycle'
import { configureDefaultHostMcpTrustedRuntimeAuthority } from './services/tools/mcp/mcp-trusted-runtime-authority'
import { initializeProductionHostMcpTrustedRuntimeAuthority } from './services/tools/mcp/mcp-trusted-runtime-config-loader'
import {
  configureProviderNeutralCommandTaskHistoryRoot,
  initializeProviderNeutralCommandTaskHistoryRetention,
  shutdownProviderNeutralCommandServices,
} from './services/tools/runtime-command/provider-neutral-command-executor'
import {
  initializeRuntimeCommandControlPlane,
  shutdownRuntimeCommandControlPlane,
} from './services/tools/runtime-command/runtime-command-control-plane'
import { shutdownRuntimeTaskNotifications } from './services/tools/runtime-command/runtime-task-notification-queue'
import { installPlanTrashPort } from './services/trash/plan-trash-port'
import { installWorkspaceFilesystemAuthorityPort } from './services/workspace/files/workspace-filesystem-authority-port'
import { createWorkbenchMediaProtocolHandler } from './services/workspace/media/workbench-media-protocol'
import { installSessionImageRequestOrigin } from './main/session-image-request-origin'
import { installPlanMutationAuthorityPort } from './services/workspace/plans/plan-mutation-authority-port'
import {
  deletePlanTrashItemPermanently,
  listPlanTrashItems,
  restorePlanTrashItem,
} from './services/workspace/plans/plan-store-operations'
import { WorkspaceRegistryService } from './services/workspace/registry/workspace-registry-service'
import { normalizeFilesystemPathForComparison } from './services/sandbox/filesystem/filesystem-path-normalization'
import { installWorkspaceSidecarAuthorityHost } from './services/workspace/sidecars/workspace-sidecar-authority-port'

const mainProcessLogger = createMainProcessLogger({
  onBootStage: code => recordDiagnostic({ kind: 'boot', code }),
  userDataDir: (() => {
    try { return app.getPath('userData') } catch { return undefined }
  })(),
})
mainProcessLogger.installConsoleMirror()
mainProcessLogger.installFatalErrorHandlers({
  showErrorBox: (title, content) => {
    if (!app.isReady() || mainProcessLogger.isStartupReady()) return dialog.showErrorBox(title, content)
    try {
      const choice = dialog.showMessageBoxSync({ type: 'error', title, message: content,
        buttons: ['导出启动诊断包 / Export diagnostics', '退出 / Quit'], defaultId: 1, cancelId: 1, noLink: true })
      if (choice === 0) saveStartupDiagnostics(mainProcessLogger.getLastBootStage())
    } catch { dialog.showErrorBox(title, content) }
  },
  exitProcess: (code) => app.exit(code),
})
const stopStartupWatchdog = mainProcessLogger.startStartupWatchdog()
mainProcessLogger.recordBootStage(
  'process_start',
  `version=${app.getVersion()} packaged=${app.isPackaged} platform=${hostEnvironment.platform}-${hostEnvironment.arch} display=${hostEnvironment.display} electron=${process.versions.electron}`,
)

crashReporter.start({ uploadToServer: false })
app.on('child-process-gone', (_event, details) => {
  if (details.reason !== 'clean-exit') {
    console.error('[Main] Child process gone:', {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      name: details.name,
    })
    recordRuntimeProcessDiagnostic({
      eventType: 'child_process_gone', processType: details.type, reason: details.reason, exitCode: details.exitCode,
    })
  }
})

const appUserModelId = resolveAppUserModelId(app.isPackaged)
app.setName('鸿宝书')

const mainOwnedWorkspaceAuthorityDependencies = Object.freeze({
  loadWorkspaces: () => new WorkspaceRegistryService({
    normalizeFilesystemPathForComparison,
  }).loadWorkspaces(),
})
installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(
  mainOwnedWorkspaceAuthorityDependencies,
))
installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort(
  mainOwnedWorkspaceAuthorityDependencies,
))
installPlanMutationAuthorityPort(createMainOwnedPlanMutationAuthorityPort(
  mainOwnedWorkspaceAuthorityDependencies,
))
installPlanTrashPort(Object.freeze({
  listPlanTrashItems,
  restorePlanTrashItem,
  deletePlanTrashItemPermanently,
}))
installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
installRuntimeLocaleGuardHostPorts()
protocol.registerSchemesAsPrivileged([
  {
    scheme: EXTENSION_RESOURCE_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: GEN_UI_RESOURCE_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: WORKBENCH_MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

const hasSingleInstanceLock = app.requestSingleInstanceLock()
const diagnosticJournal = (() => {
  if (!hasSingleInstanceLock) return
  try {
    const journal = startDiagnosticJournal(app.getPath('userData'))
    journal.record({ kind: 'boot', code: mainProcessLogger.getLastBootStage() })
    return journal
  } catch { return undefined }
})()
if (!hasSingleInstanceLock) {
  mainProcessLogger.recordBootStage('single_instance_lock_busy', 'quitting duplicate instance')
  stopStartupWatchdog()
  app.quit()
}
// Domain IPC handlers and transient OAuth/CLI probes attach independent shutdown
// hooks on `app`; raise the cap above that fixed fan-out without disabling leak checks.
app.setMaxListeners(24)

console.log('[Main] ====== main process boot ======')

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
})
process.stderr.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
})

attachRuntimeProcessErrorDiagnosticHandlers(process)

// Suppress expected Electron warnings for HBS-polyfilled extension
// permissions and blocked third-party subframes,
// while preserving Node's built-in warning output for all genuine runtime warnings.
{
  const [defaultWarningListener] = process.listeners('warning')
  if (defaultWarningListener) {
    process.removeListener('warning', defaultWarningListener)
    process.on('warning', (warning) => {
      if (warning.name === 'ExtensionLoadWarning' && warning.message.includes('browser-extensions')) return
      if (warning.name === 'electron' && warning.message.startsWith('Failed to load URL:')) return
      defaultWarningListener(warning)
    })
  }
}

// Keep `app.userAgentFallback` aligned with the runtime Chromium UA so cross-origin
// OOPIFs and Web Workers in the built-in browser match top-level navigation headers.
if (typeof app.userAgentFallback === 'string' && app.userAgentFallback) {
  app.userAgentFallback = sanitizeBrowserUserAgent(app.userAgentFallback)
}

// Prevent WebRTC in app renderers, iframes, and billing windows from bypassing
// configured proxies or probing local/ISP network interfaces over UDP. The
// built-in browser partition uses `default_public_interface_only` so standard
// HTTPS video/voice calls work while keeping private LAN interfaces hidden.
app.on('web-contents-created', (_event, contents) => {
  const isBuiltInBrowserSession = app.isReady()
    && contents.session === session.fromPartition(BROWSER_PARTITION, { cache: true })
  contents.setWebRTCIPHandlingPolicy(
    isBuiltInBrowserSession ? 'default_public_interface_only' : 'disable_non_proxied_udp',
  )
})

// Ensure every standalone desktop window (including billing/login windows) gets
// the HBS window icon and Windows taskbar AppDetails before it is shown.
app.on('browser-window-created', (_event, window) => {
  applyWindowBrandIdentity(window, { setIcon: true })
})

const applicationPlatform = createApplicationPlatform(hostEnvironment)
const hardwareAccelerationAtStartup = applicationPlatform.configureGraphics(app, process.env, loadStartupHardwareAcceleration())
const windowPlatform = createWindowPlatform(hostEnvironment, process.env, app.commandLine)
let mainDisplayScale = 1

let liveIsland: ReturnType<typeof registerLiveIsland> | undefined
let liveDesktop: ReturnType<typeof bindLiveDesktop> | undefined
let shutdownSecretaryCalls: ReturnType<typeof registerExtensionsHandlers> | undefined
let mainWindow: BrowserWindow | null = null
let isExplicitQuit = false
let mainStartupReady = false
let mainApplicationReady = false
let pendingShowFromSecondInstance = false
const productLinks = new ProductLinkHost(() => { if (mainStartupReady) showMainWindow() }, (channel) => { mainWindow?.webContents.send(channel) })
const externalFiles = new ExternalFileOpenHost(
  () => { if (mainStartupReady) showMainWindow() },
  (channel) => { mainWindow?.webContents.send(channel) },
)
productLinks.acceptArguments(process.argv)
externalFiles.acceptArguments(process.argv, {
  defaultApp: Boolean(process.defaultApp),
  execPath: process.execPath,
  appPath: app.getAppPath(),
})
app.on('open-url', (event, url) => { event.preventDefault(); productLinks.accept(url) })
app.on('open-file', (event, filePath) => { event.preventDefault(); externalFiles.acceptFilePath(filePath) })
let installOnExit = false
let appShutdownComplete = false
let shutdownTerminalWorkbench: (() => Promise<void>) | undefined
let shutdownBrowserWorkbench: (() => Promise<void>) | undefined
let shutdownModelHandlers: (() => void) | undefined
let shutdownInstructionPredictionHandlers: (() => void) | undefined
let shutdownAuxiliaryRoutingHandlers: (() => void) | undefined
let shutdownProviderQuotaHandlers: (() => void) | undefined
let appUpdateService: AppUpdateService | undefined
const versionInstallation = process.platform === 'win32' && app.isPackaged
  ? windowsVersionInstallation(process.execPath) : undefined
const shellExecutable = versionInstallation?.launcher ?? process.execPath
let disposeAppUpdatePowerListeners: (() => void) | undefined
let disposePluginAutoUpdateListeners: (() => void) | undefined

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
const HOST_PINNED_MAIN_APP_LOCATION = createHostPinnedAppLocation({
  devServerUrl: VITE_DEV_SERVER_URL,
  packagedEntryPath: path.join(__dirname, '../dist/index.html'),
})

const composerDraftClose = new ComposerDraftCloseCoordinator(request => {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('草稿保存未确认：输入窗口已关闭。')
  mainWindow.webContents.send(CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL, request)
})
const mainShutdown = createMainShutdown({
  window: () => mainWindow,
  translator: getMainTranslator,
  location: HOST_PINNED_MAIN_APP_LOCATION,
  updater: () => appUpdateService,
  saveDrafts: () => composerDraftClose.prepareClose(),
  startQuit: startMainShutdown,
})
ipcMain.on(CHAT_COMPOSER_DRAFT_READY_CHANNEL, event => {
  try { assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch { return }
  composerDraftClose.markReady()
})
ipcMain.on(CHAT_COMPOSER_DRAFT_FLUSH_RESULT_CHANNEL, (event, result: unknown) => {
  try { assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch { return }
  composerDraftClose.complete(result)
})
subscribeSessionPermanentDeletion(sessionIds => {
  cleanupDeletedSessionsGenUiData(sessionIds)
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(CHAT_COMPOSER_DRAFT_DELETED_CHANNEL, { sessionIds })
})

function registerWorkbenchMediaProtocol() {
  const devOrigin = VITE_DEV_SERVER_URL ? new URL(VITE_DEV_SERVER_URL).origin : undefined
  const imageOrigin = devOrigin ?? 'file://'
  installSessionImageRequestOrigin(session.defaultSession, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, imageOrigin)
  protocol.handle(WORKBENCH_MEDIA_SCHEME, createWorkbenchMediaProtocolHandler(devOrigin ?? 'null', imageOrigin))
}

function loadBrandImage(assetRelativePath: string) {
  const assetPath = resolveExistingBrandAssetPath({
    appPath: app.getAppPath(),
    fallbackAppPath: path.resolve(__dirname, '..'),
    isPackaged: app.isPackaged,
    assetRelativePath,
  })
  if (!assetPath) {
    return null
  }

  const image = nativeImage.createFromPath(assetPath)
  return image.isEmpty() ? null : image
}

function loadWindowBrandIcon() {
  for (const assetRelativePath of resolveWindowBrandAssetCandidates(hostEnvironment.platform)) {
    const image = loadBrandImage(assetRelativePath)
    if (image) return image
  }
  return null
}

const brandedWindows = new WeakSet<BrowserWindow>()

function applyWindowBrandIdentity(window: BrowserWindow, options?: { setIcon?: boolean }) {
  if (window.isDestroyed() || brandedWindows.has(window)) return
  brandedWindows.add(window)
  if (options?.setIcon) {
    const brandWindowIcon = loadWindowBrandIcon()
    if (brandWindowIcon) window.setIcon(brandWindowIcon)
  }
  applyWindowsWindowBrandDetails(window, {
    appId: appUserModelId,
    appPath: app.getAppPath(),
    fallbackAppPath: path.resolve(__dirname, '..'),
    execPath: shellExecutable,
    isPackaged: app.isPackaged,
    displayName: getMainTranslator()('common.appName'),
    relaunchCommand: formatWindowsCommandLine(shellExecutable, app.isPackaged ? [] : [app.getAppPath()]),
  })
}

function showMainWindow() {
  if (!mainWindow) {
    createWindow({ loadApplication: mainApplicationReady })
    return
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }

  mainWindow.show()
  mainWindow.focus()
}

const trayController = createMainTrayController({
  getWindow: () => mainWindow,
  hideWindow: () => { if (mainWindow) windowPlatform.sendToBackground(mainWindow) },
  requestQuit: () => mainShutdown.request('quit'),
  showWindow: () => showMainWindow(),
})

const floatingAssistant = createFloatingAssistantController({
  displayScale: windowPlatform.scaleForDisplay,
  openWorkbench: () => showMainWindow(),
  icon: () => loadBrandImage(APP_ICON_ASSET) ?? null,
  disable: () => syncProductBootstrap(updateProductBootstrap({ windowBehavior: { floatingDockEnabled: false } })),
  getTranslator: getMainTranslator,
  getLocale: getMainLocale,
})

function syncProductBootstrap(snapshot: ProductBootstrapState) {
  applyMainAppearance(mainWindow?.webContents, snapshot.appearance, mainDisplayScale)
  if (app.isReady() && !isExplicitQuit) floatingAssistant.sync(snapshot.windowBehavior.floatingDockEnabled)
  trayController.sync()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(PRODUCT_BOOTSTRAP_CHANGED_CHANNEL, { ...snapshot, hardwareAccelerationAtStartup })
}

async function maybeShowCloseTip() {
  const t = getMainTranslator()
  const { windowBehavior } = loadProductBootstrap()
  if (windowBehavior.closeTipShown) {
    return
  }

  await dialog.showMessageBox({
    type: 'info',
    title: t('tray.tip.title'),
    message: t('tray.tip.message', { appName: t('common.appName') }),
    detail: t('tray.tip.detail'),
    buttons: [t('tray.tip.confirm')],
    defaultId: 0,
    noLink: true,
  })

  updateProductBootstrap({
    windowBehavior: {
      closeTipShown: true,
    },
  })
}

const hbsPermissionConfirmationWindow = createHbsPermissionConfirmationWindowHost({
  ...(VITE_DEV_SERVER_URL ? { devServerUrl: VITE_DEV_SERVER_URL } : {}),
  packagedEntryPath: path.join(__dirname, '../dist/permission-confirmation.html'),
  getAppearance: () => loadMainWindowPreferences().appearance,
  getDisplayScale: () => mainDisplayScale,
})

/** system 档由 Main 按当前系统外观解析；授权窗口不自己判断主题。 */
function resolveMainThemePreset(): ResolvedThemePreset {
  const { themePreset, extensionTheme } = loadMainWindowPreferences().appearance
  const builtin = findBuiltinThemeContribution(extensionTheme)
  if (builtin?.baseTheme) return builtin.baseTheme
  return themePreset === 'system'
    ? nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    : themePreset
}

const hbsPermissionDialogs = createMainHbsPermissionDialogs({
  getTranslator: getMainTranslator,
  getLocale: getMainLocale,
  confirmationWindow: hbsPermissionConfirmationWindow,
  getTheme: resolveMainThemePreset,
})

async function hideMainWindowToBackground(options?: { showTip?: boolean }) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  trayController.sync()
  const result = windowPlatform.sendToBackground(mainWindow)

  if (result === 'hidden' && options?.showTip) {
    await maybeShowCloseTip()
  }
}

function escapeLoadFailedHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function buildMainApplicationLoadFailedHtml(): string {
  const locale = getMainLocale()
  const t = getMainTranslator()
  const appName = t('common.appName')
  const title = escapeLoadFailedHtml(t('electronUi.startupFailedTitle', { appName }))
  const detail = escapeLoadFailedHtml(t('electronUi.startupFailedDetail'))
  const closeLabel = escapeLoadFailedHtml(t('electronUi.startupFailedClose'))
  return `<!doctype html>
<html lang="${escapeLoadFailedHtml(locale)}">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeLoadFailedHtml(appName)}</title>
    <style>
      :root { color-scheme: light dark; font-family: "Segoe UI", system-ui, sans-serif; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f5f7; color: #34343a; -webkit-app-region: drag; }
      main { max-width: 480px; padding: 32px; text-align: center; }
      h1 { margin: 0 0 10px; font-size: 20px; }
      p { margin: 0; color: #666872; font-size: 14px; line-height: 1.6; }
      button { margin-top: 20px; padding: 8px 18px; border: 0; border-radius: 8px; background: #d94b45; color: white; font: inherit; cursor: pointer; -webkit-app-region: no-drag; }
      @media (prefers-color-scheme: dark) { body { background: #17181b; color: #ececf0; } p { color: #a8aab2; } }
    </style>
  </head>
  <body><main><h1>${title}</h1><p>${detail}</p><button type="button" onclick="window.close()">${closeLabel}</button></main></body>
</html>`
}

function loadMainApplication(win: BrowserWindow) {
  void loadMainWindowDocument({
    window: win,
    target: VITE_DEV_SERVER_URL
      ? { kind: 'url', value: VITE_DEV_SERVER_URL }
      : { kind: 'file', value: path.join(__dirname, '../dist/index.html') },
    fallbackUrl: `data:text/html;charset=utf-8,${encodeURIComponent(buildMainApplicationLoadFailedHtml())}`,
    onLoadFailure: (error) => {
      console.error('[Main] Main application document failed to load:', error)
    },
  }).then((result) => {
    if (result.status === 'loaded' && mainStartupReady) versionInstallation?.confirm()
    if (result.status === 'fallback_failed') {
      console.error('[Main] Main application failure document could not be loaded')
    }
  })
}

function deferMainStartupTask<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    setImmediate(() => {
      void task().then(resolve, reject)
    })
  })
}

function createWindow(options: { loadApplication?: boolean } = {}) {
  const brandWindowIcon = loadWindowBrandIcon()
  const initialBackgroundColor = resolveMainThemePreset() === 'dark' ? '#17181b' : '#f5f5f7'
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  mainDisplayScale = windowPlatform.scaleForDisplay(display)
  let boundsScale = mainDisplayScale
  const createdWindow = new BrowserWindow({
    ...fitMainWindow(display.workArea, undefined, mainDisplayScale),
    frame: false,
    title: getMainTranslator()('common.appName'),
    titleBarStyle: 'hidden',
    backgroundColor: initialBackgroundColor,
    // Keep the HWND hidden until Windows Shell AppDetails are written; showing
    // before setAppDetails causes the taskbar to bind electron.exe's atom icon.
    show: false,
    ...(brandWindowIcon ? { icon: brandWindowIcon } : {}),
    webPreferences: {
      zoomFactor: mainDisplayScale,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  applyWindowBrandIdentity(createdWindow)
  mainWindow = createdWindow
  bindLiveMediaWindow(createdWindow.webContents, () => {
    if (mainWindow === createdWindow) invalidateLiveWatchRenderer()
  })
  liveIsland?.rebind()
  let displayId = display.id
  const fitToScreen = () => {
    if (createdWindow.isDestroyed() || createdWindow.isMinimized()) return
    const current = createdWindow.getBounds()
    const target = screen.getDisplayMatching(current)
    displayId = target.id
    const nextScale = windowPlatform.scaleForDisplay(target)
    if (mainDisplayScale !== nextScale) {
      mainDisplayScale = nextScale
      applyMainAppearance(createdWindow.webContents, loadMainWindowPreferences().appearance, nextScale)
    }
    if (createdWindow.isMaximized() || createdWindow.isFullScreen()) return
    const { minWidth, minHeight, ...bounds } = fitMainWindow(target.workArea, current, nextScale, boundsScale)
    boundsScale = nextScale
    createdWindow.setMinimumSize(minWidth, minHeight)
    if (bounds.width !== current.width || bounds.height !== current.height || bounds.x !== current.x || bounds.y !== current.y) {
      createdWindow.setBounds(bounds)
    }
  }
  createdWindow.on('moved', () => {
    if (screen.getDisplayMatching(createdWindow.getBounds()).id !== displayId) fitToScreen()
  })
  createdWindow.on('restore', fitToScreen)
  createdWindow.on('unmaximize', fitToScreen)
  createdWindow.on('leave-full-screen', fitToScreen)
  const refreshScale = async () => {
    if (await windowPlatform.refreshDisplays() && !createdWindow.isDestroyed() && !isExplicitQuit) {
      fitToScreen()
      floatingAssistant.refreshScale()
    }
  }
  const displaysChanged = () => {
    fitToScreen()
    void refreshScale()
  }
  createdWindow.on('focus', refreshScale)
  screen.on('display-metrics-changed', displaysChanged)
  screen.on('display-added', displaysChanged)
  screen.on('display-removed', displaysChanged)
  createdWindow.once('closed', () => {
    screen.off('display-metrics-changed', displaysChanged)
    screen.off('display-added', displaysChanged)
    screen.off('display-removed', displaysChanged)
  })
  installHostPinnedTopLevelNavigationGuard(
    createdWindow.webContents,
    HOST_PINNED_MAIN_APP_LOCATION,
  )
  attachRuntimeProcessWindowDiagnosticHandlers(mainWindow)

  createdWindow.once('ready-to-show', () => {
    if (!createdWindow.isDestroyed() && !createdWindow.isVisible()) createdWindow.show()
  })
  createdWindow.webContents.on('did-finish-load', () => {
    if (!createdWindow.isDestroyed()) applyMainAppearance(createdWindow.webContents, loadMainWindowPreferences().appearance, mainDisplayScale)
  })

  createdWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (shouldOpenExternalFromHostPinnedApp({
      targetUrl: url,
      senderUrl: createdWindow.webContents.getURL(),
      senderMainFrameUrl: createdWindow.webContents.mainFrame.url,
      location: HOST_PINNED_MAIN_APP_LOCATION,
    })) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  createdWindow.on('show', () => {
    trayController.refreshMenu()
    appUpdateService?.setWindowActive(true)
    getMarketplaceCatalogService().notifyTrigger('window_active')
    currentExtensionRemoteUpdateScheduler()?.notifyTrigger('window_active')
  })

  createdWindow.on('focus', () => {
    appUpdateService?.setWindowActive(true)
    getMarketplaceCatalogService().notifyTrigger('window_active')
    currentExtensionRemoteUpdateScheduler()?.notifyTrigger('window_active')
  })

  createdWindow.on('restore', () => {
    appUpdateService?.setWindowActive(true)
    getMarketplaceCatalogService().notifyTrigger('window_active')
    currentExtensionRemoteUpdateScheduler()?.notifyTrigger('window_active')
  })

  createdWindow.on('hide', () => {
    trayController.refreshMenu()
    appUpdateService?.setWindowActive(false)
  })

  createdWindow.on('minimize', () => {
    appUpdateService?.setWindowActive(false)
  })

  createdWindow.on('maximize', () => {
    createdWindow.webContents.send('window-maximized-changed', true)
  })

  createdWindow.on('unmaximize', () => {
    createdWindow.webContents.send('window-maximized-changed', false)
  })

  createdWindow.show()

  createdWindow.on('close', (event) => {
    if (isExplicitQuit) {
      if (!appShutdownComplete) {
        event.preventDefault()
        cancelAgentHooksShutdown()
      }
      return
    }

    const { windowBehavior } = loadMainWindowPreferences()
    if (windowBehavior.closeAction === 'hide') {
      event.preventDefault()
      void hideMainWindowToBackground({
        showTip: windowBehavior.minimizeToTray,
      })
    } else {
      event.preventDefault()
      mainShutdown.request('quit')
    }
  })
  createdWindow.on('unresponsive', () => mainShutdown.setUnresponsive(true))
  createdWindow.on('responsive', () => mainShutdown.setUnresponsive(false))
  createdWindow.webContents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) { composerDraftClose.reset(); mainShutdown.resetRenderer() }
  })
  const recoverRenderer = createMainWindowRendererRecovery({
    canRecover: () => mainApplicationReady && !isExplicitQuit && !createdWindow.isDestroyed(),
    reload: () => loadMainApplication(createdWindow),
    confirmRetry: async () => {
      const t = getMainTranslator()
      const choice = await dialog.showMessageBox(createdWindow, {
        type: 'error', title: t('common.appName'), message: t('window.repeatedCrash'),
        buttons: [t('prototype.ui.reload'), t('tray.quitApp')], defaultId: 0, cancelId: 1, noLink: true,
      })
      return choice.response === 0
    },
    quit: () => app.quit(),
  })
  createdWindow.webContents.on('render-process-gone', (_event, details) => {
    mainShutdown.resetRenderer()
    composerDraftClose.reset()
    void recoverRenderer(details.reason).catch((error) => console.error('[Main] Renderer recovery failed:', error))
  })

  createdWindow.webContents.on('context-menu', (_event, params) => {
    const t = getMainTranslator()
    const menu = new Menu()

    if (params.isEditable) {
      menu.append(new MenuItem({ label: t('context.undo'), role: 'undo', accelerator: 'CmdOrCtrl+Z' }))
      menu.append(new MenuItem({ label: t('context.redo'), role: 'redo', accelerator: 'CmdOrCtrl+Y' }))
      menu.append(new MenuItem({ type: 'separator' }))
      menu.append(new MenuItem({ label: t('context.cut'), role: 'cut', accelerator: 'CmdOrCtrl+X' }))
      menu.append(new MenuItem({ label: t('context.copy'), role: 'copy', accelerator: 'CmdOrCtrl+C' }))
      menu.append(new MenuItem({ label: t('context.paste'), role: 'paste', accelerator: 'CmdOrCtrl+V' }))
      menu.append(new MenuItem({ type: 'separator' }))
      menu.append(new MenuItem({ label: t('context.selectAll'), role: 'selectAll', accelerator: 'CmdOrCtrl+A' }))
    } else if (params.selectionText) {
      menu.append(new MenuItem({ label: t('context.copy'), role: 'copy', accelerator: 'CmdOrCtrl+C' }))
    }

    if (menu.items.length > 0) {
      menu.popup()
    }
  })

  if (options.loadApplication ?? mainApplicationReady) {
    loadMainApplication(createdWindow)
  }

  createdWindow.on('closed', () => {
    if (mainWindow === createdWindow) { mainShutdown.resetRenderer(); composerDraftClose.reset(); mainWindow = null }
  })
  return { window: createdWindow }
}

ipcMain.handle('window:minimize', (event) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  mainWindow?.minimize()
})
ipcMain.handle('window:maximize', (event) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize()
    return
  }

  mainWindow?.maximize()
})
ipcMain.handle('window:close', (event) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  mainWindow?.close()
})
ipcMain.handle('window:quit', (event) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  mainShutdown.request('quit')
})
ipcMain.handle('window:hide', (event) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  hideMainWindowToBackground()
})
ipcMain.handle('window:show', (event) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  showMainWindow()
})
ipcMain.handle('window:isMaximized', (event) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  return mainWindow?.isMaximized() ?? false
})
ipcMain.handle('window:edit-command', (event, command: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll') => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  if (!mainWindow) {
    return false
  }

  const webContents = mainWindow.webContents
  switch (command) {
    case 'undo':
      webContents.undo()
      return true
    case 'redo':
      webContents.redo()
      return true
    case 'cut':
      webContents.cut()
      return true
    case 'copy':
      webContents.copy()
      return true
    case 'paste':
      webContents.paste()
      return true
    case 'selectAll':
      webContents.selectAll()
      return true
    default:
      return false
  }
})

type ConversationExportPayload = {
  content?: string
  defaultBaseName?: string
  extension?: 'md' | 'txt'
  bom?: boolean
  windowsLineEndings?: boolean
}

function sanitizeExportBaseName(value: unknown) {
  const text = typeof value === 'string' && value.trim() ? value.trim() : 'hbs-conversation'
  const sanitized = text.replace(/[<>:"/\\|?*\x00-\x1F]+/g, '-').replace(/\s+/g, ' ').trim()
  return sanitized.slice(0, 120) || 'hbs-conversation'
}

function normalizeConversationExportContent(payload: ConversationExportPayload) {
  const source = typeof payload.content === 'string' ? payload.content : ''
  const body = payload.windowsLineEndings
    ? source.replace(/\r?\n/g, '\r\n')
    : source.replace(/\r\n?/g, '\n')
  return payload.bom ? `\uFEFF${body}` : body
}

function getConversationExportExtension(payload: ConversationExportPayload) {
  return payload.extension === 'txt' ? 'txt' : 'md'
}

ipcMain.handle('window:conversation-export:save', async (event, payload: ConversationExportPayload) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  const content = normalizeConversationExportContent(payload ?? {})
  if (!content.trim()) {
    return { ok: false, error: 'empty_export' }
  }

  const extension = getConversationExportExtension(payload ?? {})
  const baseName = sanitizeExportBaseName(payload?.defaultBaseName)
  const defaultPath = path.join(app.getPath('documents'), `${baseName}.${extension}`)
  const filters = extension === 'txt'
    ? [{ name: 'Text', extensions: ['txt'] }]
    : [{ name: 'Markdown', extensions: ['md', 'markdown'] }]
  const result = mainWindow
    ? await dialog.showSaveDialog(mainWindow, { defaultPath, filters })
    : await dialog.showSaveDialog({ defaultPath, filters })
  if (result.canceled || !result.filePath) {
    return { ok: false, canceled: true }
  }

  writeFileSync(result.filePath, content, 'utf8')
  return { ok: true, path: result.filePath }
})

ipcMain.handle('window:conversation-export:write-temp', (event, payload: ConversationExportPayload) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  const content = normalizeConversationExportContent(payload ?? {})
  if (!content.trim()) {
    return { ok: false, error: 'empty_export' }
  }

  const extension = getConversationExportExtension(payload ?? {})
  const baseName = sanitizeExportBaseName(payload?.defaultBaseName)
  const exportDir = path.join(app.getPath('temp'), 'hongbaoshu-conversation-exports')
  mkdirSync(exportDir, { recursive: true })
  const filePath = path.join(exportDir, `${baseName}.${extension}`)
  writeFileSync(filePath, content, 'utf8')
  return { ok: true, path: filePath }
})
ipcMain.handle('window:close-behavior:get', (event) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  return loadProductBootstrap().windowBehavior
})
ipcMain.handle('window:close-behavior:set', (event, updates: {
  closeAction?: 'quit' | 'hide'
  minimizeToTray?: boolean
  reopenEntryPoint?: 'activity_bar' | 'titlebar_menu' | 'system_tray'
  floatingDockEnabled?: boolean
  closeTipShown?: boolean
}) => {
  assertHostPinnedMainFrame(event, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  const snapshot = updateProductBootstrap({ windowBehavior: updates })
  syncProductBootstrap(snapshot)
  return snapshot.windowBehavior
})

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return
  mainProcessLogger.recordBootStage('app_ready')
  await ensureLocaleMessagesLoaded(getMainLocale()).catch(() => {})
  applicationPlatform.configureWebAuthn(app)
  const initialWindowScale = windowPlatform.refreshDisplays()
  const hostBuildInfo = resolveHostAppBuildInfo({ version: app.getVersion() })
  console.log(formatHostStartupDiagnosticBanner(hostBuildInfo, { isPackaged: app.isPackaged }))
  app.setName(getMainTranslator()('common.appName'))
  app.setAppUserModelId(appUserModelId)
  // Fail-closed permission handlers on the default session: sandboxed extension
  // and MCP App iframes must never inherit implicit camera/microphone/geolocation access.
  installHostPagePermissions(session.defaultSession, () => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  registerWorkbenchMediaProtocol()

  mainProcessLogger.recordBootStage('storage_root')
  const appStorageBaseDir = (() => {
    try {
      return resolveAppStorageBaseDir()
    } catch (error) {
      console.error('[Main] App-owned storage root unavailable:', error)
      return undefined
    }
  })()
  if (appStorageBaseDir) {
    registerHostPrivateMutationRoot(appStorageBaseDir)
    mainProcessLogger.recordBootStage('secret_store_init')
    try {
      await initializeOwnerOnlySecretStoreEncryption(safeStorage)
    } catch (error) {
      console.warn('[Main] OS-backed secret-store encryption unavailable; retaining owner-only ACL:', error)
    }
    try {
      installProjectMemoryStorageRoot(path.join(appStorageBaseDir, 'project-memory'))
    } catch (error) {
      console.error('[Main] Private project-memory storage root unavailable:', error)
    }
    try {
      installInstructionPredictionStorageRoot(path.join(appStorageBaseDir, 'instruction-prediction'))
    } catch (error) {
      console.error('[Main] Private instruction-prediction storage root unavailable:', error)
    }
  }
  try {
    if (!appStorageBaseDir) throw new Error('app_storage_root_unavailable')
    const mcpRuntimeInitialization = initializeProductionHostMcpTrustedRuntimeAuthority({
      appStorageBaseDir,
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged,
      appVersion: app.getVersion(),
    })
    if (mcpRuntimeInitialization.status === 'unavailable') {
      console.error(
        '[Main] MCP native trusted Runtime configuration unavailable:',
        mcpRuntimeInitialization.reasonCode,
      )
    }
  } catch (error) {
    try {
      configureDefaultHostMcpTrustedRuntimeAuthority({
        isPackaged: app.isPackaged,
        appVersion: app.getVersion(),
      })
    } catch {
      // MCP IPC remains registered for honest unavailable projections; runtime
      // resolution itself fails closed when no Host authority can be installed.
    }
    console.error('[Main] MCP trusted Runtime authority initialization failed:', error)
  }
  void ensureBundledWindowsPowerShellOnProcessPath(process.env, {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  }).catch(error => (
    console.warn('[Main] Bundled Windows PowerShell PATH setup failed:', error)
  ))
  void ensureRegisteredWindowsGitOnProcessPath().catch(error => (
    console.warn('[Main] Registered Windows Git PATH lookup failed:', error)
  ))
  try { trayController.sync() } catch (error) { console.warn('[Main] Tray startup failed:', error) }
  void trayController.resolveImage().then(() => {
    if (!isExplicitQuit && !appShutdownComplete) trayController.sync()
  }).catch(error => console.warn('[Main] Tray image refresh failed:', error))

  mainProcessLogger.recordBootStage('db_init')
  try {
    if (!appStorageBaseDir) throw new Error('app_storage_root_unavailable')
    configureProviderNeutralCommandTaskHistoryRoot(path.join(
      appStorageBaseDir,
      'runtime',
      'provider-neutral-command',
    ))
    try {
      await registerDbHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
    } catch (initialDbError) {
      if (!hasInitializedDatabase() && isPreReleaseWorkbenchError(initialDbError)) {
        let legacyDbPath: string | undefined
        try { legacyDbPath = resolveDatabasePath() } catch { legacyDbPath = undefined }
        const archiveResult = legacyDbPath
          ? archiveWorkbenchDatabaseFiles({ databasePath: legacyDbPath, reason: 'legacy-schema' })
          : { status: 'nothing_to_archive' as const }
        if (archiveResult.status === 'archived') {
          console.warn(
            `[Main] Archived legacy database (${archiveResult.files.join(', ')}) to ${archiveResult.backupDir}; initializing fresh database.`,
          )
          mainProcessLogger.recordBootStage('db_legacy_archived_retrying')
          await registerDbHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
          // A successful archive leaves a new store. Clear only stale session selections.
          try {
            const config = loadConfig()
            const pointers = [config.lastSessionId, ...(config.workspaces ?? []).map(workspace => workspace.sessionId)]
            clearResetSessionHistoryConfigPointers(pointers.filter((id): id is string =>
              typeof id === 'string' && id.length > 0 && !getSessionById(id)))
          } catch (error) {
            console.warn('[Main] Could not clear stale session selections after archival:', error)
          }
        } else {
          if (archiveResult.status === 'failed') {
            console.error('[Main] Failed to automatically archive legacy database:', archiveResult.error)
          }
          throw initialDbError
        }
      } else {
        throw initialDbError
      }
    }
    registerSessionHistoryRewindHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
    registerChatContextResetHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
    const permissionModePersistence = inspectHbsNewSessionPermissionModePersistence()
    if (permissionModePersistence === 'absent') {
      const config = loadConfig()
      const migratedMode = config.lastSessionId
        ? projectConfirmedWorkspaceReviewerModeFromMetadata(
            getSessionById(config.lastSessionId)?.metadata,
          )
        : undefined
      const targetMode = migratedMode ?? 'request'
      const persisted = persistHbsNewSessionPermissionMode(targetMode, {
        profileId: ':workspace',
        approvalPolicy: 'on-request',
      })
      if (!persisted.ok) {
        console.warn('[Main] New-session permission-mode migration was not persisted; using safe request default.')
      }
    } else if (permissionModePersistence === 'unavailable') {
      console.warn('[Main] Settings unavailable; skipped new-session permission-mode migration and kept safe request default.')
    }
  } catch (error) {
    console.error('[Main] DB handlers failed:', error)
    if (!hasInitializedDatabase()) {
      if (isExplicitQuit) return
      stopStartupWatchdog()
      const trialProfilePath = applicationPlatform.trialProfilePath(app.isPackaged, process.env)
      const databasePath = appStorageBaseDir
        ? path.join(appStorageBaseDir, '.config', 'workbench.db')
        : undefined
      let currentUserDataPath: string | undefined
      try { currentUserDataPath = app.getPath('userData') } catch { currentUserDataPath = undefined }
      try {
        await recoverDatabaseStartupFailure({
          error,
          databasePath,
          logPath: mainProcessLogger.logPath,
          trialProfilePath,
          currentUserDataPath,
          isExplicitQuit: () => isExplicitQuit,
          showMessageBox: (dialogOptions) => dialog.showMessageBox(dialogOptions),
          exportDiagnostics: code => saveStartupDiagnostics(mainProcessLogger.getLastBootStage(), code),
          showErrorBox: (title, content) => dialog.showErrorBox(title, content),
          ensureDirectory: (directoryPath) => { mkdirSync(directoryPath, { recursive: true }) },
          relaunch: (args) => { app.relaunch(args.length > 0 ? { args } : undefined) },
          logError: (message, err) => console.error(message, err),
        })
      } catch (recoveryError) {
        console.error('[Main] Database startup recovery failed:', recoveryError)
        dialog.showErrorBox('鸿宝书 · HongBaoShu', '无法完成数据库启动恢复。\nUnable to recover database startup.')
      } finally {
        app.quit()
      }
      return
    }
  }
  mainProcessLogger.recordBootStage('db_ready')
  try { initializeRuntimeProcessDiagnostics() } catch (err) {
    console.error('[Main] Runtime process diagnostics unavailable:', err)
  }

  // Start durable execution and Command recovery before registering their IPC
  // consumers. Outbox recovery yields between batches.
  const runtimeEventLedger = getRuntimeEventLedgerStore()
  const durableExecutionControlPlaneInitialization = initializeRuntimeDurableExecutionControlPlane({
    ledger: runtimeEventLedger,
  })
  const commandControlPlaneInitialization = initializeRuntimeCommandControlPlane({
    ledger: runtimeEventLedger,
  })
  try {
    if (!appStorageBaseDir) throw new Error('app_storage_root_unavailable')
    const taskHistoryRetention = await initializeProviderNeutralCommandTaskHistoryRetention({
      historyRootDirectory: path.join(
        appStorageBaseDir,
        'runtime',
        'provider-neutral-command',
      ),
    })
    if (taskHistoryRetention.status === 'failed') {
      console.error(
        '[Main] Provider-neutral command task history retention unavailable:',
        taskHistoryRetention.reasonCode,
      )
    }
  } catch {
    console.error(
      '[Main] Provider-neutral command task history retention unavailable:',
      'task_history_root_unavailable',
    )
  }

  try {
    if (!appStorageBaseDir) throw new Error('app_storage_root_unavailable')
    const hbsPermissionSecurityRoot = path.join(appStorageBaseDir, 'security')
    const hbsPermissionCatalogPath = path.join(
      hbsPermissionSecurityRoot,
      'codex-permission-profiles.json',
    )
    mkdirSync(hbsPermissionSecurityRoot, { recursive: true })
    const catalogLoad = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot: hbsPermissionSecurityRoot,
      catalogPath: hbsPermissionCatalogPath,
      workspaceRoots: (loadConfig().workspaces ?? []).map((workspace) => workspace.path),
      generation: 1,
      loadedAt: new Date().toISOString(),
    })
    installHbsTrustedPermissionProfileCatalog(catalogLoad)
    if (catalogLoad.status === 'unavailable') {
      console.error('[Main] HBS custom permission catalog unavailable:', catalogLoad.reasonCode)
    }
  } catch {
    installHbsTrustedPermissionProfileCatalog(Object.freeze({
      status: 'unavailable' as const,
      reasonCode: 'hbs_permission_profile_catalog_io_unavailable' as const,
      details: Object.freeze(['catalog_security_root_initialization_failed']),
    }))
    console.error('[Main] HBS custom permission catalog unavailable: initialization failed')
  }

  try {
    initializeSessionRuntimeCacheLifecycle()
    registerConfigHandlers(
      () => mainWindow,
      HOST_PINNED_MAIN_APP_LOCATION,
      {
        workspaceAuthority: mainOwnedWorkspaceAuthorityDependencies,
        liveIslandWindow: () => liveIsland?.window() ?? null,
        onProductBootstrapChanged: syncProductBootstrap,
        hardwareAccelerationAtStartup,
        onLocalePreferenceChanged: () => {
          void ensureLocaleMessagesLoaded(getMainLocale()).finally(() => {
            trayController.refreshMenu()
            if (loadProductBootstrap().windowBehavior.floatingDockEnabled) {
              floatingAssistant.sync(true)
            }
          })
        },
      },
    )
  } catch (err) { console.error('[Main] Config handlers failed:', err) }
  try {
    registerClarificationRequestHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
    registerHbsPermissionHandlers(
      () => mainWindow,
      HOST_PINNED_MAIN_APP_LOCATION,
      hbsPermissionDialogs.confirmPermissionProfileChange,
      hbsPermissionDialogs.confirmWorkspaceRootSelectionChange,
    )
  } catch (err) { console.error('[Main] Clarification handlers failed:', err) }
  try {
    registerChatProxyHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
    registerContextCompactionCommandHandlers(
      () => mainWindow,
      HOST_PINNED_MAIN_APP_LOCATION,
      contextCompactionCommandService,
      loadChatHandler,
    )
  } catch (err) { console.error('[Main] Chat handlers failed:', err) }
  try { registerDiagnosticHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, diagnosticJournal) }
  catch (err) { console.error('[Main] Diagnostic handlers unavailable:', err) }
  try { registerCliHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] CLI handlers failed:', err) }
  mainProcessLogger.recordBootStage('bundled_packages')
  try {
    const extensions = getExtensionManager()
    extensions.onInstallationsChanged(() => getBuiltinModuleManager().notify())
    const resourceRoot = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'build')
    extensions.setPluginUiRoot(path.join(resourceRoot, 'plugin-ui'))
    await installInitialWorkbenchPackages(extensions, path.join(resourceRoot, 'plugins'))
    try {
      await reconcileLegacyCatalogStdioExtensions(extensions)
    } catch (error) { console.error('[Main] Legacy catalog MCP wrapper reconciliation failed; existing state retained:', error) }
  } catch (error) { console.error('[Main] Workbench package migration failed; existing state retained:', error) }
  let userTerminals: ReturnType<typeof registerTerminalWorkbenchHandlers>['terminals'] | undefined
  try {
    const terminalWorkbench = registerTerminalWorkbenchHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
    userTerminals = terminalWorkbench.terminals
    shutdownTerminalWorkbench = terminalWorkbench.shutdown
  } catch (err) { console.error('[Main] Terminal workbench handlers failed:', err) }
  try {
    installMainWorktreeManagement({ terminals: () => userTerminals, publish: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(WORKTREE_CHANNELS.changed) } })
    registerWorkspaceHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, { getUserTerminals: () => userTerminals })
  } catch (err) { console.error('[Main] Workspace handlers failed:', err) }
  try { shutdownModelHandlers = registerModelHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Model handlers failed:', err) }
  try {
    registerPlanHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  } catch (err) { console.error('[Main] Plan handlers failed:', err) }
  try {
    registerTrashHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  } catch (err) { console.error('[Main] Trash handlers failed:', err) }
  try {
    registerStorageHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  } catch (err) { console.error('[Main] Storage handlers failed:', err) }
  try {
    registerAssetHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  } catch (err) { console.error('[Main] Asset handlers failed:', err) }
  try { shutdownSecretaryCalls = registerExtensionsHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, undefined, () => syncProductBootstrap(loadProductBootstrap())) } catch (err) { console.error('[Main] Extension handlers failed:', err) }
  try { registerGenUiHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Gen UI handlers failed:', err) }
  try { registerDocumentsHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Documents handlers failed:', err) }
  registerConversationContextPolicyHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  try { registerAgentUsageHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Agent usage handlers failed:', err) }
  try { shutdownProviderQuotaHandlers = registerProviderQuotaHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Provider quota handlers failed:', err) }
  try { registerUserProfileHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] User profile handlers failed:', err) }
  try { shutdownInstructionPredictionHandlers = registerInstructionPredictionHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Instruction prediction handlers failed:', err) }
  try { shutdownAuxiliaryRoutingHandlers = registerAuxiliaryRoutingHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Auxiliary routing handlers failed:', err) }
  try { registerAgentHooksHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Agent hook handlers failed:', err) }
  try { registerMcpHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] MCP handlers failed:', err) }
  try {
    registerRuntimeCapabilityHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  } catch (err) { console.error('[Main] Runtime capability handlers failed:', err) }
  try { registerRuntimeContextAuditHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Runtime context audit handlers failed:', err) }
  try { registerRuntimeEventLedgerHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Runtime event ledger handlers failed:', err) }
  try {
    shutdownBrowserWorkbench = registerBrowserWorkbenchHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, () => {
      try {
        const preference = loadLocalePreference()
        if (preference !== 'system') return resolveBaseAppLocale(preference)
      } catch { /* Keep using the system language when config is unavailable. */ }
      return app.getPreferredSystemLanguages?.()[0] ?? app.getLocale()
    })
    if (appStorageBaseDir) {
      const registry = new CompanionRegistry({ base: appStorageBaseDir, home: homedir(), developmentAppPath: app.isPackaged ? undefined : app.getAppPath(), executable: process.execPath, platform: hostEnvironment.platform,
        bundle: path.join(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'build'), 'plugins/browser-control') })
      const enabled = () => getExtensionManager().readWorkbenchInstallations().some(item => item.installed && item.enabled && item.manifest.id === 'hbs.browser-control')
      let active = enabled()
      let siteDomains = ''
      const companion: CompanionService = new CompanionService(registry, () => {
        getBrowserWorkbenchHost().publishControlActivity()
        const domains = [...new Set(companion.state().profiles.flatMap(profile => profile.tabs.map(tab => new URL(tab.url).hostname)))].sort().join('\n')
        if (domains !== siteDomains) {
          siteDomains = domains
          void Promise.resolve().then(notifySecretarySitesChanged).catch(err => console.warn('[Main] Browser site refresh failed:', err))
        }
      }, async dir => {
        if (await shell.openPath(dir)) throw new Error('companion_reveal_failed')
      }, undefined, () => active)
      bindBrowserCompanion(companion)
      const unsubscribe = getBuiltinModuleManager().subscribe(() => {
        const previous = active
        active = enabled()
        if (previous && !active) void companion.request({ action: 'uninstall_host' }).catch(err => console.error('[Main] Browser companion cleanup failed:', err))
      })
      const shutdown = shutdownBrowserWorkbench
      shutdownBrowserWorkbench = async () => { unsubscribe(); await shutdown() }
      if (active) await companion.start()
    }
  } catch (err) { console.error('[Main] Browser workbench initialization failed:', err) }
  try { registerComputerUseHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Computer use handlers failed:', err) }
  try { registerNotificationHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Notification handlers failed:', err) }
  try { registerSettingsHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, syncProductBootstrap) } catch (err) { console.error('[Main] Settings handlers failed:', err) }
  try { registerServiceConfigurationHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Service configuration handlers failed:', err) }
  try { liveDesktop = bindLiveDesktop(() => mainWindow, showMainWindow) } catch (err) { console.error('[Main] Live desktop binding failed:', err) }
  try {
    if (liveDesktop) liveIsland = registerLiveIsland(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, liveDesktop.control)
  } catch (err) { console.error('[Main] Live island failed:', err) }
  try { registerVoiceHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Voice handlers failed:', err) }
  try { registerSkillManagementService(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION) } catch (err) { console.error('[Main] Skill management service failed:', err) }
  try {
    appUpdateService = new AppUpdateService({
      currentVersion: app.getVersion(),
      prepareWindowsUpdate: versionInstallation
        ? event => versionInstallation.prepare(event, app.commandLine.hasSwitch('user-data-dir') ? appStorageBaseDir : undefined)
        : undefined,
      isPackaged: app.isPackaged,
      initialAllowPrerelease: loadAppUpdatePreferences().allowPrerelease,
      onAllowPrereleaseChanged: (allowPrerelease) => {
        updateAppUpdatePreferences({ allowPrerelease })
      },
      requestApplicationQuit: () => startMainShutdown(true),
    })
    registerAppUpdateHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, appUpdateService,
      () => mainShutdown.request('update'))
  } catch (err) { console.error('[Main] App update handlers failed:', err) }
  registerAppResourcesHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION, productLinks, externalFiles)
  registerFileBatchHandlers(() => mainWindow, HOST_PINNED_MAIN_APP_LOCATION)
  if (process.defaultApp && process.argv[1]) app.setAsDefaultProtocolClient('hongbaoshu', process.execPath, [path.resolve(process.argv[1])])
  else if (versionInstallation) app.setAsDefaultProtocolClient('hongbaoshu', shellExecutable)
  else app.setAsDefaultProtocolClient('hongbaoshu')
  const mainTranslator = getMainTranslator()
  const localizedAppDisplayName = mainTranslator('common.appName')
  void deferMainStartupTask(() => ensureWindowsToastAppIdentity({
    isPackaged: app.isPackaged,
    appUserModelId,
    appDisplayName: localizedAppDisplayName,
    iconSourcePath: resolveExistingBrandAssetPath({
      appPath: app.getAppPath(),
      fallbackAppPath: path.resolve(__dirname, '..'),
      isPackaged: app.isPackaged,
      assetRelativePath: APP_ICON_ASSET,
    }),
    appStorageBaseDir,
  })).catch((error) => {
    console.warn('[Main] Windows Toast AppUserModelId registration skipped:', error)
  })
  void deferMainStartupTask(() => ensureWindowsMarkdownOpenWithAssociation({
    isPackaged: app.isPackaged,
    execPath: shellExecutable,
    appUserModelId,
    appDisplayName: localizedAppDisplayName,
    markdownTypeDescription: mainTranslator('electronUi.markdownDocument'),
    openWithLabel: mainTranslator('electronUi.openWithApp', { appName: localizedAppDisplayName }),
  })).catch((error) => {
    console.warn('[Main] Windows Markdown OpenWith registration skipped:', error)
  })

  // Warm the independent chat runtime only after its lightweight proxy exists.
  // Command execution already awaits its own fact-spine initialization, and
  // Chat dispatches share the proxy's warm-up promise. Load the workbench now
  // so unrelated Main-owned Workspace/Plan/Asset surfaces are never held behind
  // either runtime's cold recovery or dynamic import.
  // Runtime warm-up remains lifecycle-bound instead of being declared
  // permanently unavailable merely because a slow disk, antivirus scan, or
  // first dynamic import crossed an arbitrary startup wall-clock budget. The
  // workbench window is created separately below.
  const chatRuntimeInitialization = deferMainStartupTask(() => warmChatProxyHandlers())
  const commandControlPlaneReadiness = commandControlPlaneInitialization
  const runtimeReadiness = Promise.allSettled([
    chatRuntimeInitialization,
    commandControlPlaneReadiness,
    durableExecutionControlPlaneInitialization,
  ])
  await initialWindowScale
  mainApplicationReady = true
  mainStartupReady = true
  if (isExplicitQuit) return
  mainProcessLogger.recordBootStage('create_window')
  if (mainWindow && !mainWindow.isDestroyed()) {
    loadMainApplication(mainWindow)
  } else {
    createWindow({ loadApplication: true })
  }
  stopStartupWatchdog()
  mainProcessLogger.markStartupReady()
  if (versionInstallation && app.commandLine.hasSwitch('hbs-update-failed')) {
    console.warn('[AppUpdate] Version switch failed. The previous version was reopened.')
    const t = getMainTranslator()
    dialog.showErrorBox(t('common.appName'), t('settings.update.switchFailed'))
  }
  void deferMainStartupTask(async () => {
    const { startVideoRecovery } = await import('./services/tools/video-generation/video-recovery')
    if (!isExplicitQuit) stopVideoRecovery = startVideoRecovery(sessionId => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(VIDEO_RECEIPTS.changed, sessionId)
    })
  }).catch(() => console.warn('[Video] Startup recovery unavailable.'))
  if (pendingShowFromSecondInstance) {
    pendingShowFromSecondInstance = false
    showMainWindow()
  }
  triggerStartupDetection(() => mainWindow)
  if (appUpdateService) {
    const onSystemResume = () => { appUpdateService?.notifyTrigger('system_resume') }
    const onScreenUnlock = () => { appUpdateService?.notifyTrigger('screen_unlock') }
    powerMonitor.on('resume', onSystemResume)
    powerMonitor.on('unlock-screen', onScreenUnlock)
    disposeAppUpdatePowerListeners = () => {
      powerMonitor.removeListener('resume', onSystemResume)
      powerMonitor.removeListener('unlock-screen', onScreenUnlock)
    }
    appUpdateService.startAutomaticChecks()
  }
  try {
    const marketplaceCatalog = getMarketplaceCatalogService()
    const remoteUpdateScheduler = currentExtensionRemoteUpdateScheduler()
    const onPluginSystemResume = () => {
      marketplaceCatalog.notifyTrigger('system_resume')
      remoteUpdateScheduler?.notifyTrigger('system_resume')
    }
    const onPluginScreenUnlock = () => {
      marketplaceCatalog.notifyTrigger('screen_unlock')
      remoteUpdateScheduler?.notifyTrigger('screen_unlock')
    }
    powerMonitor.on('resume', onPluginSystemResume)
    powerMonitor.on('unlock-screen', onPluginScreenUnlock)
    disposePluginAutoUpdateListeners = () => {
      powerMonitor.removeListener('resume', onPluginSystemResume)
      powerMonitor.removeListener('unlock-screen', onPluginScreenUnlock)
    }
    try {
      if (readDiscoveryPreferences(loadConfig(['pluginDiscovery']).pluginDiscovery).autoSync) marketplaceCatalog.startAutomaticChecks()
    } catch { console.warn('[Main] Marketplace auto-sync skipped because settings are unavailable.') }
    remoteUpdateScheduler?.startAutomaticChecks()
  } catch (error) {
    console.warn('[Main] Plugin marketplace auto-update scheduler failed to start:', error)
  }
  try {
    syncProductBootstrap(loadProductBootstrap())
  } catch (error) {
    console.warn('[Main] Product bootstrap preferences unavailable:', error)
  }

  const [
    chatRuntimeResult,
    commandControlPlaneResult,
    durableExecutionControlPlaneResult,
  ] = await runtimeReadiness
  if (commandControlPlaneResult.status === 'fulfilled') {
    const commandFactRecovery = commandControlPlaneResult.value
    if (commandFactRecovery.status === 'unavailable') {
      console.error(
        '[Main] Command fact spine unavailable:',
        commandFactRecovery.reasonCode ?? 'runtime_command_fact_spine_unavailable',
      )
    }
  } else {
    console.error('[Main] Command fact spine unavailable: runtime_command_fact_spine_unavailable')
  }
  if (durableExecutionControlPlaneResult.status === 'fulfilled') {
    const durableExecutionRecovery = durableExecutionControlPlaneResult.value
    if (durableExecutionRecovery.status === 'unavailable') {
      console.error(
        '[Main] Durable execution observer unavailable:',
        durableExecutionRecovery.reasonCode,
      )
    }
  } else {
    console.error(
      '[Main] Durable execution observer unavailable:',
      'runtime_durable_execution_control_plane_unavailable',
    )
  }
  if (chatRuntimeResult.status === 'rejected') {
    markChatProxyHandlersUnavailable()
    console.error('[Main] Chat runtime unavailable:', CHAT_RUNTIME_INITIALIZATION_ERROR_CODE)
  }
}).catch((error: unknown) => {
  stopStartupWatchdog()
  mainProcessLogger.handleFatalError('app_when_ready', error)
})

app.on('window-all-closed', () => {
  if (applicationPlatform.quitOnLastWindowClosed) app.quit()
})

app.on('quit', (_event, exitCode) => {
  stopStartupWatchdog()
  console.log(`[Main] app quit (exitCode=${exitCode})`)
  disposeAppUpdatePowerListeners?.()
  disposeAppUpdatePowerListeners = undefined
  disposePluginAutoUpdateListeners?.()
  disposePluginAutoUpdateListeners = undefined
  getMarketplaceCatalogService().dispose()
  currentExtensionRemoteUpdateScheduler()?.dispose()
  mainShutdown.dispose()
  const launched = appUpdateService?.handleAppQuit(exitCode, installOnExit)
  if (installOnExit && !launched && exitCode === 0) {
    console.error('[AppUpdate] Installer did not start on exit.')
    const t = getMainTranslator()
    dialog.showErrorBox(t('common.appName'), t('settings.update.launchFailed'))
  }
  appUpdateService?.dispose()
})

app.on('before-quit', (event) => {
  if (appShutdownComplete) return
  event.preventDefault()
  if (isExplicitQuit) {
    cancelAgentHooksShutdown()
    return
  }
  if (!mainApplicationReady && !mainWindow) startMainShutdown(false)
  else mainShutdown.request('quit')
})

let stopVideoRecovery: (() => void) | undefined
function startMainShutdown(installDownloaded: boolean) {
  if (isExplicitQuit) return
  isExplicitQuit = true
  stopVideoRecovery?.()
  installOnExit = installDownloaded
  commitAppShutdown()
  void shutdownMainApplication().catch(error => {
    console.error('[Main] Application shutdown failed:', error)
  }).finally(() => {
    appShutdownComplete = true
    app.quit()
  })
}

async function shutdownMainApplication(): Promise<void> {
  const secretaryClosed = shutdownSecretaryCalls?.().catch(error => console.error('[Main] Secretary call shutdown failed:', error))
  const watchesClosed = shutdownLiveWatches().catch(error => console.error('[Main] Live watch shutdown failed:', error))
  try { await shutdownTerminalWorkbench?.() } catch (error) { console.error('[Main] Terminal shutdown failed:', error) }
  bindBrowserCompanion(undefined)
  try { await shutdownBrowserWorkbench?.() } catch (error) { console.error('[Main] Browser shutdown failed:', error) }
  shutdownModelHandlers?.()
  shutdownInstructionPredictionHandlers?.()
  shutdownAuxiliaryRoutingHandlers?.()
  shutdownProviderQuotaHandlers?.()
  floatingAssistant.dispose()
  trayController.destroy()
  await shutdownChatProxyHandlers()
  await Promise.all([watchesClosed, secretaryClosed])
  try { await shutdownExtensionLiveCalls() } catch (error) { console.error('[Main] Extension call shutdown failed:', error) }
  try { await shutdownComputerUseHandlers() } catch (error) { console.error('[Main] Computer use shutdown failed:', error) }
  try { await shutdownVoiceHandlers() } catch (error) { console.error('[Main] Voice shutdown failed:', error) }
  liveDesktop?.dispose()
  try { await shutdownAgentHooksHandlers() } catch (error) { console.error('[Main] Hook shutdown failed:', error) }
  let mcpShutdownError: unknown
  try {
    await stopAllMcpServers()
  } catch (error) {
    mcpShutdownError = error
    console.error('[Main] MCP process-tree shutdown was not confirmed:', error)
  }
  await shutdownProviderNeutralCommandServices()
  shutdownRuntimeDurableExecutionControlPlane()
  shutdownRuntimeCommandControlPlane()
  shutdownRuntimeCapabilityHandlers()
  shutdownRuntimeTaskNotifications()
  let cacheShutdownError: unknown
  try {
    await shutdownSessionRuntimeCacheLifecycle()
  } catch (error) {
    cacheShutdownError = error
    console.error('[Main] Session runtime cache cleanup failed:', error)
  }
  await diagnosticJournal?.flush()
  try { await flushLastSessionWrites() }
  catch (error) { console.error('[Main] Last session preference was not saved:', error) }
  await shutdownAgentUsageHandlers()
  await flushInstructionPredictionStore()
  await shutdownDb()
  clearSharedRuntimeServices()
  if (mcpShutdownError) throw mcpShutdownError
  if (cacheShutdownError) throw cacheShutdownError
}

app.on('activate', () => {
  if (!mainStartupReady) {
    pendingShowFromSecondInstance = true
    mainProcessLogger.write('INFO', '[Boot] activate arrived before startup completed; queued window show')
    return
  }
  if (mainWindow) {
    showMainWindow()
    return
  }

  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.on('second-instance', (_event, argv, workingDirectory) => {
  productLinks.acceptArguments(argv)
  externalFiles.acceptArguments(argv, {
    defaultApp: Boolean(process.defaultApp),
    execPath: process.execPath,
    appPath: app.getAppPath(),
    workingDirectory,
  })
  if (!mainStartupReady) {
    pendingShowFromSecondInstance = true
    mainProcessLogger.write('INFO', '[Boot] second-instance arrived before startup completed; queued window show')
    return
  }
  if (mainWindow) {
    showMainWindow()
    return
  }

  createWindow()
})
