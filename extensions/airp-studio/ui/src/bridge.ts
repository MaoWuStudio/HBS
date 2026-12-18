// SPDX-License-Identifier: MPL-2.0
import type { StageSnapshot, SurfaceSlotEntry, WorkspaceSlotsSnapshot } from './types'

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface TurnAdmission {
  worldId: string
  token: string
  turnId: string | null
  terminal: Record<string, unknown> | null
}

export interface BridgeHandlers {
  onReady: () => void
  onRouteContext: (queryParams: Record<string, string>, active: boolean) => void
  onSnapshotMode: (summary: Record<string, unknown>) => void | Promise<void>
  onWorldChanged: () => void
  onWorkspaceSlotsChanged?: (snapshot: WorkspaceSlotsSnapshot) => void
  onError: (message: string) => void
}

export class StudioBridge {
  private serial = 0
  private pending = new Map<string, PendingCall>()
  private jobs = new Map<string, TurnAdmission>()
  private recovered = new Set<string>()
  private watchingTools = new Set<string>()
  private pumping = false
  private lastRevision = 0
  private lastTheme = ''
  private lastTokensJson = ''
  ready = false
  active = true
  surfaceSlots: SurfaceSlotEntry[] = []

  constructor(private readonly handlers: BridgeHandlers) {
    window.addEventListener('message', event => {
      void this.handleMessage(event).catch(err => {
        this.handlers.onError(err instanceof Error ? err.message : String(err))
      })
    })
  }

  request<T = unknown>(type: string, fields: Record<string, unknown> = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const requestId = String(++this.serial)
      this.pending.set(requestId, {
        resolve: value => resolve(value as T),
        reject,
      })
      parent.postMessage({ channel: 'hbs:app', type, requestId, ...fields }, '*')
    })
  }

  async rpc<T = unknown>(tool: string, action: string, input: Record<string, unknown> = {}): Promise<T> {
    const reply = await this.request<{ structuredContent?: { ok?: boolean; value?: unknown; revision?: unknown; error?: { message?: string } } }>(
      'plugin-service:call',
      { server: 'engine', tool, args: { action, ...input } },
    )
    const result = reply?.structuredContent
    if (result?.ok !== true) {
      throw new Error(result?.error?.message ?? '世界运行时返回了无效回执。')
    }
    if (typeof result.revision === 'number' && Number.isFinite(result.revision)) {
      this.lastRevision = Math.max(this.lastRevision, result.revision)
    }
    return result.value as T
  }

  library<T = unknown>(action: string, input: Record<string, unknown> = {}): Promise<T> {
    return this.rpc<T>('airp_library', action, input)
  }

  workbenchAction<T = unknown>(action: Record<string, unknown>): Promise<T> {
    return this.request<T>('workbench:action', { action })
  }

  workspaceSlots<T = unknown>(action: Record<string, unknown>): Promise<T> {
    return this.request<T>('workspace-slots:request', { action })
  }

  stage<T = unknown>(action: string, worldId: string, input: Record<string, unknown> = {}): Promise<T> {
    return this.rpc<T>('airp_stage', action, { worldId, ...input })
  }

  device<T = unknown>(action: string, worldId: string, input: Record<string, unknown> = {}): Promise<T> {
    return this.rpc<T>('airp_device', action, { worldId, ...input })
  }

  async captureViewport(context: Record<string, unknown>, width: number, height: number): Promise<{ url: string; fileName?: string }> {
    return this.request<{ url: string; fileName?: string }>('viewport-snapshot:capture', {
      request: { appId: 'hub', context, width, height },
    })
  }

  async pump(worldId: string | null): Promise<void> {
    if (this.pumping || !this.ready || !this.active || !worldId) return
    this.pumping = true
    try {
      if (!this.recovered.has(worldId)) {
        const previousTurns = await this.stage<Array<{ sessionKey: string; claimId: string }>>('outstandingTurns', worldId)
        for (const previous of previousTurns) {
          if (this.jobs.has(previous.sessionKey)) continue
          await this.request('agent-runtime:abort-turn', { sessionKey: previous.sessionKey })
          await this.stage('releaseInterruptedTurn', worldId, { claimId: previous.claimId })
        }
        this.recovered.add(worldId)
      }
      while (this.active) {
        const job = await this.stage<{ sessionKey: string; token: string; mediaId?: string; request: Record<string, unknown> } | null>('claimTurn', worldId)
        if (!job) break
        const admission: TurnAdmission = { worldId, token: job.token, turnId: null, terminal: null }
        this.jobs.set(job.sessionKey, admission)
        try {
          const mediaFiles = job.mediaId ? [await this.modelImage(job.mediaId)] : []
          const started = await this.request<{ turnId: string }>('agent-runtime:run-turn', {
            request: { ...job.request, mediaFiles },
          })
          admission.turnId = started.turnId
          if (admission.terminal) await this.completeTurn(admission.terminal)
        } catch (err) {
          this.jobs.delete(job.sessionKey)
          const message = err instanceof Error ? err.message : String(err)
          await this.stage('finishTurn', worldId, { token: job.token, error: message })
          this.handlers.onError(message)
        }
      }
    } finally {
      this.pumping = false
    }
  }

  private async modelImage(mediaId: string): Promise<string> {
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.src = '/__plugin-data/media/' + encodeURIComponent(mediaId)
    await image.decode()
    const scale = Math.min(1, 768 / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height)
    const raw = canvas.toDataURL('image/png').split(',')[1]
    const result = await this.request<{ fileName: string }>('plugin-service:store-media', {
      name: 'observation.png',
      mimeType: 'image/png',
      base64: raw,
    })
    return result.fileName
  }

  private async completeTurn(event: Record<string, unknown>): Promise<void> {
    const sessionKey = typeof event.sessionKey === 'string' ? event.sessionKey : ''
    const job = this.jobs.get(sessionKey)
    if (!job) return
    if (!job.turnId) {
      job.terminal = event
      return
    }
    if (job.turnId !== event.turnId) return
    this.jobs.delete(sessionKey)
    const error = event.type === 'turn_failed' ? (typeof event.error === 'string' && event.error ? event.error : '角色回合失败。') : undefined
    await this.stage('finishTurn', job.worldId, { token: job.token, ...(error ? { error } : {}) })
    await this.stage('flushChanges', job.worldId)
    this.handlers.onWorldChanged()
  }

  private watchToolChanges(worldId: string): void {
    if (this.watchingTools.has(worldId)) return
    this.watchingTools.add(worldId)
    const poll = async () => {
      if (!this.active || ![...this.jobs.values()].some(job => job.worldId === worldId)) {
        this.watchingTools.delete(worldId)
        return
      }
      try {
        await this.stage('flushChanges', worldId)
      } catch (err) {
        this.watchingTools.delete(worldId)
        this.handlers.onError(err instanceof Error ? err.message : String(err))
        return
      }
      setTimeout(() => void poll(), 750)
    }
    queueMicrotask(() => void poll())
  }

  private async handleMessage(event: MessageEvent<unknown>): Promise<void> {
    const m = event.data as Record<string, unknown> | null
    if (!m || typeof m !== 'object') return

    if (event.source === window && window !== parent && m.channel === 'hbs:app-context') {
      const ctx = (m.context as Record<string, unknown> | undefined) ?? {}
      await this.handlers.onSnapshotMode((ctx.summary as Record<string, unknown> | undefined) ?? ctx)
      return
    }
    if (event.source !== parent) return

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
      for (const [key, val] of Object.entries(tokens)) {
        if (key.startsWith('--') && typeof val === 'string') {
          document.documentElement.style.setProperty(key, val)
        }
      }
      return
    }

    if (m.channel === 'hbs:app-context') {
      const ctx = (m.context as Record<string, unknown> | undefined) ?? {}
      if (ctx.snapshotMode) {
        await this.handlers.onSnapshotMode((ctx.summary as Record<string, unknown> | undefined) ?? ctx)
        return
      }
      this.active = ctx.active !== false
      const qp = (ctx.queryParams as Record<string, string> | undefined) ?? {}
      this.handlers.onRouteContext(qp, this.active)
      return
    }

    if (m.channel === 'hbs:app-ready') {
      this.ready = true
      try {
        const listed = await this.request<SurfaceSlotEntry[]>('surface-slots:list')
        if (Array.isArray(listed)) this.surfaceSlots = listed
      } catch {
        this.surfaceSlots = []
      }
      this.handlers.onReady()
      return
    }

    if (m.channel === 'hbs:workbench-changed') {
      const capability = m.capability
      const val = (m.value as Record<string, unknown> | undefined) ?? {}
      if (capability === 'pluginServiceV1' && val.topic === 'world.changed') {
        const rev = typeof val.revision === 'number' && Number.isFinite(val.revision) ? val.revision : undefined
        if (rev !== undefined) {
          if (rev <= this.lastRevision) return
          this.lastRevision = rev
        }
        this.handlers.onWorldChanged()
      } else if (capability === 'workspaceSlotsV1') {
        if (typeof val.slotId === 'string' && Array.isArray(val.items)) {
          this.handlers.onWorkspaceSlotsChanged?.(val as unknown as WorkspaceSlotsSnapshot)
        }
      } else if (capability === 'agentRuntimeV1') {
        const sessionKey = typeof val.sessionKey === 'string' ? val.sessionKey : ''
        if (val.type === 'tool_call' && this.jobs.has(sessionKey)) {
          this.watchToolChanges(this.jobs.get(sessionKey)!.worldId)
        }
        if (val.type === 'turn_completed' || val.type === 'turn_failed') {
          await this.completeTurn(val)
        }
      }
    }
  }
}

async function waitForStylesheet(sheet: HTMLLinkElement, href: string): Promise<void> {
  if (sheet.isConnected && sheet.getAttribute('href') === href && sheet.sheet) return
  await new Promise<void>(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sheet.removeEventListener('load', finish)
      sheet.removeEventListener('error', finish)
      resolve()
    }
    const timer = setTimeout(finish, 400)
    sheet.addEventListener('load', finish, { once: true })
    sheet.addEventListener('error', finish, { once: true })
    sheet.setAttribute('href', href)
    if (!sheet.isConnected) document.head.append(sheet)
  })
}

async function waitForSnapshotPaint(container: HTMLElement): Promise<void> {
  void container.offsetHeight
  if (document.fonts?.ready) {
    try {
      await document.fonts.ready
    } catch {
      // Ignore font readiness errors in restricted environments.
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  }
  await new Promise<void>(resolve => setTimeout(resolve, 96))
}

export async function renderSnapshotSummary(container: HTMLElement, ctx: Record<string, unknown>): Promise<void> {
  const device = ctx.device as { name?: string; skin?: string; network?: string; battery?: number; apps?: string[] } | undefined
  if (device) {
    container.dataset.snapshotKind = 'device'
    const skin = typeof device.skin === 'string' && ['ios', 'android', 'windows', 'macos'].includes(device.skin) ? device.skin : 'ios'
    const sheet = (document.querySelector('#device-skin') as HTMLLinkElement | null) ?? document.createElement('link')
    sheet.id = 'device-skin'
    sheet.rel = 'stylesheet'
    await waitForStylesheet(sheet, 'skins/' + skin + '.css')

    const shell = document.createElement('section')
    shell.className = 'device-shell'
    shell.dataset.osSkin = skin
    const bar = document.createElement('div')
    bar.className = 'device-status-bar'
    bar.textContent = `${device.network ?? '5G'} · ${device.battery ?? 100}%`
    const heading = document.createElement('h2')
    heading.textContent = device.name ?? '随身设备'
    const grid = document.createElement('div')
    grid.className = 'device-apps-grid'
    for (const app of device.apps ?? ['im', 'social', 'map', 'life']) {
      const tile = document.createElement('div')
      tile.className = 'device-app-tile'
      tile.textContent = app
      grid.append(tile)
    }
    shell.append(bar, heading, grid)
    container.replaceChildren(shell)
    await waitForSnapshotPaint(container)
    return
  }

  container.dataset.snapshotKind = 'stage'
  const snapshot = ctx as StageSnapshot
  const card = document.createElement('section')
  card.className = 'topology-stage'
  const h2 = document.createElement('h2')
  h2.textContent = snapshot.node?.name ?? snapshot.title ?? '世界现场'
  const sub = document.createElement('p')
  sub.className = 'muted'
  sub.textContent = snapshot.clock?.light ?? ''
  card.append(h2, sub)
  for (const line of (snapshot.lines ?? []).slice(-4)) {
    const p = document.createElement('p')
    p.textContent = line.text
    card.append(p)
  }
  container.replaceChildren(card)
  await waitForSnapshotPaint(container)
}
