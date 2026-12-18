// SPDX-License-Identifier: MPL-2.0
import { hydrateVoicePersonalPreferencesFromHost } from '@/features/voice/voicePersonalPreferences'
/**
 * IPC 连接服务 — 通过 Electron IPC 与主进程通信
 */

import type {
  ConfigAckPayload,
  ConnectionStatus,
  ProtocolMessage,
  WorkbenchCommandMessage,
} from '@shared/chat/workbenchMessageProtocol'
import type { RendererChatResponseEvent } from '@shared/chat/chatTurnCommand'
import { PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS } from '@shared/providers/providerModelCatalog'
import {
  createTranslator,
  detectAppLocale,
  type AppLocale,
  type LocalePreference,
  type RuntimeLocale,
} from '@shared/i18n/core'
import { allowsKeylessProviderAccess } from '@shared/providers/providerSourceKind'
import { configuredModelServiceTierRoute } from '@shared/providers/modelServiceTier'
import { useWorkbenchStore } from '@/store'
import { projectAgentConfigurationChange } from '@/store/agentConfigurationProjection'
import { PRODUCTION_CAPABILITY_STATE } from '@/features/runtime/productionCapabilityState'
import { syncProviderCustomIcons } from '@/components/brand/providerCustomIcons'
import { bridgeNowMs, logSlowBridgeStep } from './ipcBridgeDiagnostics'
import { dispatchIpcPlanCommand } from './ipcPlanBridge'
import { createIpcWorkspaceBridge } from './ipcWorkspaceBridge'

function nowIso(): string {
  return new Date().toISOString()
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function addLocalToast(message: string, type: 'success' | 'error' | 'info' | 'warning' = 'info') {
  useWorkbenchStore.getState().addToast({ message, type })
}

function detectIpcLocale(preferredSystemLanguages?: readonly string[] | null): AppLocale {
  if (Array.isArray(preferredSystemLanguages) && preferredSystemLanguages.length > 0) {
    return detectAppLocale(preferredSystemLanguages)
  }
  if (typeof navigator !== 'undefined') {
    if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
      return detectAppLocale(navigator.languages)
    }
    return detectAppLocale(navigator.language)
  }
  return 'en-US'
}

export type MessageHandler = (message: ProtocolMessage) => void
export type StatusHandler = (status: ConnectionStatus) => void

/** 获取 preload 注入的 API */
function getWorkbench(): Window['workbench'] | undefined {
  return window.workbench
}

/** Preserve the complete typed Main event; Renderer must not rebuild or narrow it. */
export function projectRendererChatResponseMessage(
  event: RendererChatResponseEvent,
): ProtocolMessage {
  return event
}

function hasConfiguredApiProvider(name: string, conf: unknown): boolean {
  if (!conf || typeof conf !== 'object') return false
  const c = conf as Record<string, unknown>
  if (c.authType === 'oauth') {
    return c.oauthConfigured === true
  }
  const apiKeys = Array.isArray(c.apiKeys) ? c.apiKeys : []
  return apiKeys.some((entry) => {
    if (!entry || typeof entry !== 'object') return false
    const key = entry as Record<string, unknown>
    return key.enabled !== false && key.configured === true
  }) || allowsKeylessProviderAccess(name, null, typeof c.baseUrl === 'string' ? c.baseUrl : null)
}

export class IpcConnection {
  private _status: ConnectionStatus = 'disconnected'
  private _cleanups: Array<() => void> = []
  private _modelRefreshPromise: Promise<void> | null = null
  private _modelRefreshPendingForce = false
  private _modelRefreshPendingRead = false
  private _modelRefreshTimer: ReturnType<typeof setInterval> | null = null
  private _connectionRun = 0
  private _startupCliStatusReceived = false
  private _startupDetectFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private _startupModelRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private readonly _workspaceBridge = createIpcWorkspaceBridge({
    emitMessage: (message) => this.onMessage?.(message),
    isConnectionRunActive: (connectionRun) => this._isConnectionRunActive(connectionRun),
  })
  private _localePreference: LocalePreference = 'system'
  private _systemLanguages: readonly string[] | null = null
  private _locale: RuntimeLocale = detectIpcLocale()
  private _t = createTranslator(this._locale)

  /** 收到任何消息时的回调（兼容历史桥接连接接口） */
  onMessage: MessageHandler | null = null

  /** 连接状态变化回调 */
  onStatusChange: StatusHandler | null = null

  /** 重连次数变化回调（IPC 模式下不需要重连，始终为 0） */
  onReconnectAttemptChange: ((attempt: number) => void) | null = null

  get status(): ConnectionStatus {
    return this._status
  }

  get reconnectAttempt(): number {
    return 0 // IPC 不需要重连
  }

  private _applyLocalePreference(preference?: LocalePreference | null) {
    this._localePreference = preference ?? 'system'
    this._locale = this._localePreference === 'system'
      ? detectIpcLocale(this._systemLanguages)
      : this._localePreference
    this._t = createTranslator(this._locale)
  }

  private async _refreshLocalePreference(
    wb?: Window['workbench'],
    connectionRun?: number,
  ): Promise<void> {
    try {
      const [preference, systemLanguages] = await Promise.all([
        wb?.getLocalePreference?.(),
        wb?.getSystemLanguages?.().catch(() => undefined),
      ])
      if (connectionRun !== undefined && !this._isConnectionRunActive(connectionRun)) return
      if (Array.isArray(systemLanguages)) {
        const cleaned = systemLanguages.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        if (cleaned.length > 0) this._systemLanguages = cleaned
      }
      this._applyLocalePreference(preference)
    } catch {
      if (connectionRun !== undefined && !this._isConnectionRunActive(connectionRun)) return
      this._applyLocalePreference(this._localePreference)
    }
  }

  /**
   * 连接到主进程（通过 IPC）
   * 对比 WebSocket: 不需要 URL，不需要握手，立即可用
   */
  connect(_url?: string): void {
    if (this._cleanups.length > 0 || this._status !== 'disconnected') {
      this.disconnect()
    }

    const wb = getWorkbench()
    if (!wb) {
      console.warn('[IPC] window.workbench 不可用（非 Electron 环境？）')
      this._setStatus('disconnected')
      return
    }

    this._modelRefreshPendingForce = false
    this._startupCliStatusReceived = false
    this._clearStartupTimers()
    const connectionRun = ++this._connectionRun
    void this._refreshLocalePreference(wb, connectionRun)

    // 监听 AI 响应
    const cleanupChat = wb.onChatResponse((event) => {
      if (!this._isConnectionRunActive(connectionRun)) return
      this.onMessage?.(projectRendererChatResponseMessage(event))
    })
    this._cleanups.push(cleanupChat)

    // 监听配置确认
    const cleanupConfig = wb.onConfigAck((data: ConfigAckPayload) => {
      if (!this._isConnectionRunActive(connectionRun)) return
      if (data.success && data.modelSelection) useWorkbenchStore.getState().acceptHostModelSelection(data.modelSelection)
      this.onMessage?.({
        type: 'config_ack',
        success: data.success,
        message: data.message,
      } as any)

      // 配置更新后只刷新模型列表，不重发 welcome（避免覆盖 backendStatus）
      if (data.success && data.modelCatalogInvalidated !== false) {
        void this._requestModelRefresh(wb, false, connectionRun)
      }
    })
    this._cleanups.push(cleanupConfig)
    const cleanupAgent = wb.onAgentConfigurationChanged?.(event => {
      if (!this._isConnectionRunActive(connectionRun)) return
      useWorkbenchStore.setState(state => ({ sessions: projectAgentConfigurationChange(state.sessions, event) }))
    })
    if (cleanupAgent) this._cleanups.push(cleanupAgent)

    const cleanupProtocol = wb.onProtocolMessage?.((data) => {
      if (!this._isConnectionRunActive(connectionRun) || !this.onMessage || !data?.type) return
      this.onMessage(data)
    })
    if (cleanupProtocol) this._cleanups.push(cleanupProtocol)

    // 监听 CLI 状态推送（启动检测 + 手动刷新）
    const cleanupCliStatus = wb.onCliStatusUpdate?.((results: any[]) => {
      if (!this._isConnectionRunActive(connectionRun)) return
      this._startupCliStatusReceived = true
      console.time('[IPC] CLI状态分发')
      this._dispatchCliResults(results)
      console.timeEnd('[IPC] CLI状态分发')
      this._scheduleStartupModelRefresh(wb, connectionRun)
    })
    if (cleanupCliStatus) this._cleanups.push(cleanupCliStatus)

    const onCatalogUpdated = () => {
      if (!this._isConnectionRunActive(connectionRun)) return
      void this._requestModelRefresh(wb, false, connectionRun)
      void hydrateVoicePersonalPreferencesFromHost(true)
    }
    const cleanupCatalog = wb.onModelCatalogUpdated?.(onCatalogUpdated)
      ?? wb.onProviderModelCatalogChanged?.(onCatalogUpdated)
    if (cleanupCatalog) this._cleanups.push(cleanupCatalog)
    this._modelRefreshTimer = setInterval(() => {
      void this._requestModelRefresh(wb, false, connectionRun)
    }, PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS)

    // IPC 连接立即就绪
    this._setStatus('connected')
    this._loadConfigAndSendWelcome(wb, connectionRun).finally(() => {
      this._scheduleStartupDetectFallback(wb, connectionRun)
      // API and CLI models need not wait for the delayed startup status push.
      // Main owns discovery and shares the in-flight CLI probe with that push.
      void this._requestModelRefresh(wb, false, connectionRun)
    })
    void this._workspaceBridge.load(wb, connectionRun)
  }

  private _clearStartupTimers(): void {
    if (this._modelRefreshTimer) {
      clearInterval(this._modelRefreshTimer)
      this._modelRefreshTimer = null
    }
    if (this._startupDetectFallbackTimer) {
      clearTimeout(this._startupDetectFallbackTimer)
      this._startupDetectFallbackTimer = null
    }
    if (this._startupModelRefreshTimer) {
      clearTimeout(this._startupModelRefreshTimer)
      this._startupModelRefreshTimer = null
    }
    this._workspaceBridge.cancel()
  }

  private _scheduleStartupDetectFallback(wb: any, connectionRun: number): void {
    if (!this._isConnectionRunActive(connectionRun)) return
    if (this._startupDetectFallbackTimer) {
      clearTimeout(this._startupDetectFallbackTimer)
    }
    this._startupDetectFallbackTimer = setTimeout(() => {
      this._startupDetectFallbackTimer = null
      if (!this._isConnectionRunActive(connectionRun) || this._startupCliStatusReceived) {
        return
      }
      this._detectCliStatusAndUpdateModels(wb, connectionRun).catch((err) => {
        console.warn('[IPC] 启动 CLI 检测和模型拉取失败:', err)
      })
    }, 6000)
  }

  private _scheduleStartupModelRefresh(wb: any, connectionRun: number): void {
    if (!this._isConnectionRunActive(connectionRun)) return
    if (this._startupModelRefreshTimer) {
      clearTimeout(this._startupModelRefreshTimer)
    }
    this._startupModelRefreshTimer = setTimeout(() => {
      this._startupModelRefreshTimer = null
      if (!this._isConnectionRunActive(connectionRun)) return
      this._requestModelRefresh(wb, false, connectionRun).catch((err) => {
        console.warn('[IPC] 启动模型拉取失败:', err)
      })
    }, 800)
  }

  /** 断开连接 */
  disconnect(): void {
    this._connectionRun += 1
    this._modelRefreshPendingForce = false
    this._modelRefreshPendingRead = false
    this._modelRefreshPromise = null
    this._clearStartupTimers()
    const cleanups = this._cleanups
    this._cleanups = []
    for (const cleanup of cleanups) {
      try {
        cleanup()
      } catch (error) {
        console.warn('[IPC] listener cleanup failed:', error)
      }
    }
    this._setStatus('disconnected')
  }

  /** 重连（IPC 模式下等同于重新 connect） */
  reconnect(): void {
    this.disconnect()
    this.connect()
  }

  refreshModels(force = true): Promise<void> {
    const wb = getWorkbench()
    const connectionRun = this._connectionRun
    if (!wb || !this._isConnectionRunActive(connectionRun)) {
      return Promise.resolve()
    }
    return this._requestModelRefresh(wb, force, connectionRun)
  }

  /**
   * 接受消息并异步分发到对应的 IPC handler。
   * 操作结果通过 onMessage 回传；返回不代表处理已经完成。
   */
  send(message: WorkbenchCommandMessage): void {
    const wb = getWorkbench()
    if (!wb) {
      return
    }

    if (message.type === 'clarification_response') {
      void wb.respondClarificationRequest?.({
        requestId: message.request_id,
        status: message.status,
        answers: message.answers,
      }).catch((err: unknown) => {
        console.error('[IPC] clarification:respond failed:', err)
      })
      return
    }

    dispatchIpcPlanCommand({
      workbench: wb,
      emitMessage: (event) => this.onMessage?.(event),
      refreshLocale: () => this._refreshLocalePreference(wb),
      getTranslator: () => this._t,
    }, message)
  }

  /**
   * 从后端加载已保存的配置，构建 welcome 消息发给前端
   * 只发一次 welcome（无模型），随后独立拉取模型列表
   */
  private async _loadConfigAndSendWelcome(wb: any, connectionRun: number): Promise<void> {
    const startedAt = bridgeNowMs()
    try {
      const config = await wb.loadConfig?.()
      if (!this._isConnectionRunActive(connectionRun)) return

      const providers: any[] = []

      if (config?.providers) {
        for (const [name, conf] of Object.entries(config.providers)) {
          const c = conf as any
          if (c.localRuntime?.engine === 'generation') continue
          providers.push({
            name,
            displayName: c.displayName || name,
            configured: hasConfiguredApiProvider(name, c),
            defaultModel: c.defaultModel || null,
            endpoint: c.baseUrl || null,
            authType: c.authType || null,
            serviceTierRoute: configuredModelServiceTierRoute(name, c) ?? null,
            modelAllowlist: Array.isArray(c.modelAllowlist) ? c.modelAllowlist : [],
            ...(c.modelPolicy && { modelPolicy: c.modelPolicy }),
            ...(c.modelAllowlistUnavailable && { modelAllowlistUnavailable: true }),
            ...(c.modelAllowlistMode ? { modelAllowlistMode: c.modelAllowlistMode } : {}),
          })
        }
      }

      // 确保所有已知 Provider 都出现在列表中（即使未配置）
      const knownProviders = ['anthropic', 'openai', 'google', 'deepseek', 'openai-codex', 'xai']
      for (const name of knownProviders) {
        if (!providers.some((p: any) => p.name === name)) {
          providers.push({ name, configured: false, modelAllowlist: [] })
        }
      }

      const cliModelAllowlist = config?.cli?.modelAllowlist && typeof config.cli.modelAllowlist === 'object'
        ? config.cli.modelAllowlist
        : {}
      const backends = [
        {
          id: 'claude_code',
          name: 'Claude Code',
          installed: false,
          available: false,
          modelAllowlist: Array.isArray(cliModelAllowlist.claude_code) ? cliModelAllowlist.claude_code : [],
        },
        {
          id: 'codex',
          name: 'Codex',
          installed: false,
          available: false,
          modelAllowlist: Array.isArray(cliModelAllowlist.codex) ? cliModelAllowlist.codex : [],
        },
        {
          id: 'grok_build',
          name: 'Grok Build',
          installed: false,
          available: false,
          modelAllowlist: Array.isArray(cliModelAllowlist.grok_build) ? cliModelAllowlist.grok_build : [],
        },
      ]

      // 发 welcome（无模型列表），UI 立即可用
      this.onMessage?.({
        type: 'welcome',
        version: '2.0.0',
        providers,
        backends,
        defaultBackend: null,
      } as any)
      logSlowBridgeStep('loadConfigAndSendWelcome', startedAt, { providerCount: providers.length })

    } catch (err) {
      if (!this._isConnectionRunActive(connectionRun)) return
      console.warn('[IPC] 加载配置失败，发送空 welcome:', err)
      this.onMessage?.({
        type: 'welcome',
        version: '2.0.0',
        providers: [],
        backends: [],
        defaultBackend: null,
      } as any)
    }
  }

  /**
   * 异步拉取模型列表，通过轻量 models_update 消息刷新模型选择器
   * 自包含：内部读取配置，不依赖外部传入的 providers
   */
  private _requestModelRefresh(
    wb: any,
    force: boolean,
    connectionRun: number,
  ): Promise<void> {
    if (!this._isConnectionRunActive(connectionRun)) {
      return Promise.resolve()
    }
    this._modelRefreshPendingRead = true
    if (force) {
      this._modelRefreshPendingForce = true
    }
    if (this._modelRefreshPromise) {
      return this._modelRefreshPromise
    }

    let request!: Promise<void>
    request = (async () => {
      // Collapse synchronous ACK/status bursts before starting disk/network work.
      await Promise.resolve()
      while (this._isConnectionRunActive(connectionRun)) {
        const forceCurrentCycle = this._modelRefreshPendingForce
        this._modelRefreshPendingForce = false
        this._modelRefreshPendingRead = false

        await this._performModelRefresh(
          wb,
          forceCurrentCycle,
          connectionRun,
        )
        if (!this._isConnectionRunActive(connectionRun)) {
          return
        }
        if (!this._modelRefreshPendingForce && !this._modelRefreshPendingRead) {
          return
        }
      }
    })().finally(() => {
      if (this._modelRefreshPromise === request) {
        this._modelRefreshPromise = null
      }
    })
    this._modelRefreshPromise = request
    return request
  }

  private async _performModelRefresh(
    wb: any,
    force: boolean,
    connectionRun: number,
  ): Promise<boolean> {
    try {
      // 读取当前配置以获取 provider 信息
      const config = await wb.loadConfig?.()
      if (!this._isConnectionRunActive(connectionRun)) return false
      const providers: any[] = []
      if (config?.providers) {
        syncProviderCustomIcons(config.providers)
        for (const [name, conf] of Object.entries(config.providers)) {
          const c = conf as any
          if (c.localRuntime?.engine === 'generation') continue
          providers.push({
            name,
            displayName: c.displayName || name,
            configured: hasConfiguredApiProvider(name, c),
            defaultModel: c.defaultModel || null,
            endpoint: c.baseUrl || null,
            authType: c.authType || null,
            serviceTierRoute: configuredModelServiceTierRoute(name, c) ?? null,
            modelAllowlist: Array.isArray(c.modelAllowlist) ? c.modelAllowlist : [],
            ...(c.modelPolicy && { modelPolicy: c.modelPolicy }),
            ...(c.modelAllowlistUnavailable && { modelAllowlistUnavailable: true }),
            ...(c.modelAllowlistMode ? { modelAllowlistMode: c.modelAllowlistMode } : {}),
          })
        }
      }
      const knownProviders = ['anthropic', 'openai', 'google', 'deepseek', 'openai-codex', 'xai']
      for (const name of knownProviders) {
        if (!providers.some((p: any) => p.name === name)) {
          providers.push({ name, configured: false, modelAllowlist: [] })
        }
      }

      const fetchedModels = await wb.fetchAllModels?.({ force })
      if (!this._isConnectionRunActive(connectionRun)) return false
      if (!fetchedModels) return false

      this.onMessage?.({
        type: 'models_update',
        models: fetchedModels,
        providers,
      } as any)

      console.log('[IPC] 模型列表已更新:', Object.entries(fetchedModels).map(([k, v]) => `${k}=${(v as any[]).length}`).join(', '))
      return true
    } catch (err) {
      console.warn('[IPC] 模型拉取失败:', err)
      return false
    }
  }

  private async _detectCliStatusAndUpdateModels(wb: any, connectionRun: number): Promise<void> {
    try {
      if (
        PRODUCTION_CAPABILITY_STATE.cliDetectionAndLogin
        && typeof wb.detectCliStatus === 'function'
      ) {
        const results = await wb.detectCliStatus()
        if (
          this._isConnectionRunActive(connectionRun)
          && Array.isArray(results)
          && results.length > 0
        ) {
          this._dispatchCliResults(results)
        }
      }
    } catch (err) {
      console.warn('[IPC] 启动 CLI 检测失败，继续拉取模型:', err)
    }

    await this._requestModelRefresh(wb, false, connectionRun)
  }

  private _dispatchCliResults(results: any[]): void {
    for (const result of results) {
      if (result.id === 'claude_code') {
        this.onMessage?.({
          type: 'claude_code_status',
          isInstalled: result.installed,
          version: result.version,
          authType: result.authType ?? 'none',
          authStatus: result.authStatus ?? 'none',
          subscriptionType: result.subscriptionType,
          runtimeHealth: result.runtimeHealth,
          healthMessage: result.healthMessage,
          credentialPresent: result.credentialPresent,
        } as any)
      } else if (result.id === 'codex') {
        this.onMessage?.({
          type: 'codex_status',
          isInstalled: result.installed,
          version: result.version,
          authType: result.authType ?? 'none',
          authStatus: result.authStatus ?? 'none',
          subscriptionType: result.subscriptionType,
          runtimeHealth: result.runtimeHealth,
          healthMessage: result.healthMessage,
          credentialPresent: result.credentialPresent,
        } as any)
      } else if (result.id === 'grok_build') {
        this.onMessage?.({
          type: 'grok_build_status',
          isInstalled: result.installed,
          version: result.version,
          authType: result.authType ?? 'none',
          authStatus: result.authStatus ?? 'none',
          subscriptionType: result.subscriptionType,
          runtimeHealth: result.runtimeHealth,
          healthMessage: result.healthMessage,
          credentialPresent: result.credentialPresent,
        } as any)
      }
    }
  }

  private _setStatus(status: ConnectionStatus): void {
    if (this._status !== status) {
      this._status = status
      this.onStatusChange?.(status)
    }
  }

  private _isConnectionRunActive(connectionRun: number): boolean {
    return connectionRun === this._connectionRun && this._status === 'connected'
  }
}

/** 单例实例（当前主链路名称） */
export const workbenchConnection = new IpcConnection()
