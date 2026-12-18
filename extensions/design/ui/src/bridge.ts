// SPDX-License-Identifier: MPL-2.0
import type { DesignWorkspaceSlotsSnapshot } from './types'

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export interface DesignBridgeHandlers {
  onReady: () => void
  onRouteContext: (queryParams: Record<string, string>, active: boolean) => void
  onChanged: () => void
  onWorkspaceSlotsChanged?: (snapshot: DesignWorkspaceSlotsSnapshot) => void
  onError: (message: string) => void
}

export class DesignBridge {
  private serial = 0
  private pending = new Map<string, PendingCall>()
  private lastRevision = 0
  private lastTheme = ''
  private lastTokensJson = ''
  private capabilities: Record<string, unknown> = {}
  ready = false
  active = true

  constructor(private readonly handlers: DesignBridgeHandlers) {
    window.addEventListener('message', event => {
      this.handleMessage(event)
    })
  }

  hasWorkspaceSlots(): boolean {
    return Boolean(this.capabilities.workspaceSlotsV1)
  }

  hasConversationDrafts(): boolean {
    return Boolean(this.capabilities.conversationDraftsV1)
  }

  request<T = unknown>(type: string, fields: Record<string, unknown> = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const requestId = String(++this.serial)
      this.pending.set(requestId, {
        resolve: v => resolve(v as T),
        reject,
      })
      parent.postMessage({ channel: 'hbs:app', type, requestId, ...fields }, '*')
    })
  }

  workspaceSlots<T = DesignWorkspaceSlotsSnapshot>(action: Record<string, unknown>): Promise<T> {
    return this.request<T>('workspace-slots:request', { action })
  }

  insertDraftText(text: string, destination: 'main' | 'side' = 'side'): Promise<unknown> {
    return this.request('conversation-drafts:insert-text', { destination, text })
  }

  async workspace<T = unknown>(action: string, input: Record<string, unknown> = {}): Promise<T> {
    const reply = await this.request<{ structuredContent?: { ok?: boolean; value?: unknown; revision?: unknown; error?: { message?: string } } }>(
      'plugin-service:call',
      { server: 'design', tool: 'design_workspace', args: { action, ...input } },
    )
    const result = reply?.structuredContent
    if (result?.ok !== true) throw new Error(result?.error?.message ?? '设计服务返回了无效回执。')
    const directRev = typeof result.revision === 'number' && Number.isFinite(result.revision) ? result.revision : undefined
    const valueRev = result.value && typeof result.value === 'object' && 'revision' in result.value
      && typeof (result.value as { revision?: unknown }).revision === 'number'
      && Number.isFinite((result.value as { revision: number }).revision)
      ? (result.value as { revision: number }).revision
      : undefined
    const rev = directRev ?? valueRev
    if (rev !== undefined) {
      this.lastRevision = Math.max(this.lastRevision, rev)
    }
    return result.value as T
  }

  private handleMessage(event: MessageEvent<unknown>): void {
    const m = event.data as Record<string, unknown> | null
    if (!m || typeof m !== 'object' || event.source !== parent) return

    if (m.channel === 'hbs:app-result') {
      const reqId = typeof m.requestId === 'string' ? m.requestId : ''
      const entry = this.pending.get(reqId)
      if (!entry) return
      this.pending.delete(reqId)
      const res = m.result as { ok?: boolean; value?: unknown; error?: { message?: string } } | undefined
      if (res?.ok) entry.resolve(res.value)
      else entry.reject(new Error(res?.error?.message ?? '宿主请求失败。'))
      return
    }

    if (m.channel === 'hbs:ui-environment') {
      const theme = typeof m.theme === 'string' ? m.theme : 'light'
      const tokens = (m.tokens as Record<string, string> | undefined) ?? {}
      const tokensJson = JSON.stringify(tokens)
      if (theme === this.lastTheme && tokensJson === this.lastTokensJson) return
      this.lastTheme = theme
      this.lastTokensJson = tokensJson
      document.documentElement.dataset.theme = theme
      for (const [k, v] of Object.entries(tokens)) {
        if (k.startsWith('--') && typeof v === 'string') document.documentElement.style.setProperty(k, v)
      }
      return
    }

    if (m.channel === 'hbs:app-context') {
      const ctx = (m.context as Record<string, unknown> | undefined) ?? {}
      this.active = ctx.active !== false
      const qp = (ctx.queryParams as Record<string, string> | undefined) ?? {}
      this.handlers.onRouteContext(qp, this.active)
      return
    }

    if (m.channel === 'hbs:app-ready') {
      this.capabilities = (m.capabilities && typeof m.capabilities === 'object' && !Array.isArray(m.capabilities))
        ? m.capabilities as Record<string, unknown>
        : {}
      this.ready = true
      this.handlers.onReady()
      return
    }

    if (m.channel === 'hbs:workbench-changed' && m.capability === 'workspaceSlotsV1') {
      const val = m.value as DesignWorkspaceSlotsSnapshot | undefined
      if (val && typeof val === 'object' && Array.isArray(val.items)) {
        this.handlers.onWorkspaceSlotsChanged?.(val)
      }
      return
    }

    if (m.channel === 'hbs:workbench-changed' && m.capability === 'pluginServiceV1') {
      const val = (m.value as Record<string, unknown> | undefined) ?? {}
      if (val.topic === 'design.changed') {
        const rev = typeof val.revision === 'number' && Number.isFinite(val.revision) ? val.revision : undefined
        if (rev !== undefined) {
          if (rev <= this.lastRevision) return
          this.lastRevision = rev
        }
        this.handlers.onChanged()
      }
    }
  }
}
