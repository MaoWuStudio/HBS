// SPDX-License-Identifier: MPL-2.0
import { readFileIconMode, updateFileIconMode } from '@/features/content/fileIconPreferences'
import { readReadingWidth, updateReadingWidth } from '@/features/content/readingWidthPreferences'
import { readChatNavigationRailPreferences, updateChatNavigationRailPreferences, type ChatNavigationRailPreferences } from '@/features/content/navigationRailPreferences'
import { readModelSelectorPreferences, updateModelSelectorAppearance, type ModelSelectorChannelBarSide, type ModelSelectorChannelLayout } from '@/features/chat/models/modelSelectorPreferences'
import { READING_WIDTH_PREFERENCE } from '@shared/settings/appearancePreferences'
import { isSettingValue, type SettingValue, type SettingsRendererRequest, type SettingsRendererResponse } from '@shared/settings/settingsOperations'
import { useWorkbenchStore } from '@/store'

function read(keys: readonly string[], sessionId?: string): Record<string, SettingValue> {
  return Object.fromEntries(keys.map((key) => {
    if (key === 'appearance.fileIconMode') return [key, readFileIconMode(true)]
    if (key === 'appearance.readingWidth') return [key, readReadingWidth(true)]
    if (key === 'appearance.chatNavigation.show') return [key, readChatNavigationRailPreferences(true, 'show').show]
    if (key === 'appearance.chatNavigation.side') return [key, readChatNavigationRailPreferences(true, 'side').side]
    if (key === 'appearance.chatNavigation.style') return [key, readChatNavigationRailPreferences(true, 'style').style]
    if (key === 'appearance.modelSelector.channelLayout') return [key, readModelSelectorPreferences(true, 'channelLayout').channelLayout]
    if (key === 'appearance.modelSelector.channelBarSide') return [key, readModelSelectorPreferences(true, 'channelBarSide').channelBarSide]
    if (key === 'appearance.thinkingDisplayMode' && sessionId) {
      const state = useWorkbenchStore.getState(), session = state.sessions.find((item) => item.id === sessionId)
      const mode = session?.metadata?.preferredThinkingDisplayMode
      return [key, mode === 'hidden' || mode === 'collapsed' || mode === 'expanded' ? mode : state.thinkingDisplayMode]
    }
    throw new Error(`settings_renderer_key_unsupported:${key}`)
  }))
}
function same(left: Readonly<Record<string, SettingValue>>, right: Readonly<Record<string, SettingValue>>, keys: readonly string[]): boolean {
  return keys.every((key) => left[key] === right[key])
}

function execute(request: SettingsRendererRequest): SettingsRendererResponse {
  let started = false
  try {
    const current = read(request.keys, request.sessionId)
    if (!request.write) return { requestId: request.requestId, ok: true, values: current, effectState: 'not_started' }
    const { before, after } = request.write
    if (!same(current, before, request.keys)) throw new Error('settings_changed_since_review')
    if (request.keys.every((key) => key.startsWith('appearance.chatNavigation.'))) {
      const patch: Partial<ChatNavigationRailPreferences> = {}
      for (const key of request.keys) {
        const value = after[key]
        if (key.endsWith('.show')) {
          if (value !== 'auto' && value !== 'always' && value !== 'off') throw new Error('settings_navigation_invalid')
          patch.show = value
        } else if (key.endsWith('.side')) {
          if (value !== 'left' && value !== 'right') throw new Error('settings_navigation_invalid')
          patch.side = value
        } else if (key.endsWith('.style')) {
          if (value !== 'capsules' && value !== 'fisheye') throw new Error('settings_navigation_invalid')
          patch.style = value
        } else {
          throw new Error('settings_navigation_invalid')
        }
      }
      started = true; updateChatNavigationRailPreferences(patch)
    } else if (request.keys.every((key) => key.startsWith('appearance.modelSelector.'))) {
      const patch: { channelLayout?: ModelSelectorChannelLayout; channelBarSide?: ModelSelectorChannelBarSide } = {}
      for (const key of request.keys) {
        const value = after[key]
        if (key.endsWith('.channelLayout')) {
          if (value !== 'row' && value !== 'bar') throw new Error('settings_model_selector_invalid')
          patch.channelLayout = value
        } else {
          if (value !== 'top' && value !== 'left' && value !== 'right') throw new Error('settings_model_selector_invalid')
          patch.channelBarSide = value
        }
      }
      started = true; updateModelSelectorAppearance(patch)
    } else if (request.keys.length === 1 && request.keys[0] === 'appearance.fileIconMode') {
      const value = after['appearance.fileIconMode']
      if (value !== 'color' && value !== 'mono') throw new Error('settings_file_icon_invalid')
      started = true; updateFileIconMode(value)
    } else if (request.keys.length === 1 && request.keys[0] === 'appearance.readingWidth') {
      const value = after['appearance.readingWidth'], definition = READING_WIDTH_PREFERENCE
      if (typeof value !== 'number' || !Number.isFinite(value) || value < definition.min || value > definition.max) throw new Error('settings_reading_width_invalid')
      started = true; updateReadingWidth(value)
    } else throw new Error('settings_renderer_unit_invalid')
    const values = read(request.keys, request.sessionId)
    if (!same(values, after, request.keys)) throw new Error('settings_renderer_readback_changed')
    return { requestId: request.requestId, ok: true, values, effectState: 'committed' }
  } catch (error) {
    let values: Record<string, SettingValue> = {}
    try { values = read(request.keys, request.sessionId) } catch { /* Do not replace unreadable storage with defaults. */ }
    const committed = started && request.write && same(values, request.write.after, request.keys)
    return { requestId: request.requestId, ok: false, values, effectState: committed ? 'committed' : started ? 'unknown' : 'not_started', error: error instanceof Error ? error.message : String(error) }
  }
}

export function connectRendererSettingsBridge(): () => void {
  const connect = () => {
    const host = window.workbench
    const stop = host?.onSettingsRendererRequest?.((raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
      const request = raw as SettingsRendererRequest
      if (typeof request.requestId !== 'string' || !Array.isArray(request.keys) || !request.keys.length || !request.keys.every((key) => typeof key === 'string')) return
      if (request.write && (!isSettingValue(request.write.before) || !isSettingValue(request.write.after))) return
      void host.respondSettingsRenderer(execute(request)).catch(() => {})
    })
    if (!stop) return
    host.setSettingsRendererReady(true)
    return () => { stop(); host.setSettingsRendererReady(false) }
  }
  const stopBridge = connect()
  const stopChanges = window.workbench?.onSettingsChanged?.((event) => {
    if (!event.sessionId || !Object.hasOwn(event.values, 'appearance.thinkingDisplayMode')) return
    const stored = event.values['appearance.thinkingDisplayMode']
    const mode = stored ?? event.effectiveValues?.['appearance.thinkingDisplayMode']
    if (mode !== 'hidden' && mode !== 'collapsed' && mode !== 'expanded') return
    const state = useWorkbenchStore.getState()
    useWorkbenchStore.setState({
      sessions: state.sessions.map((session) => {
        if (session.id !== event.sessionId) return session
        const metadata = { ...session.metadata }
        if (stored === null) delete metadata.preferredThinkingDisplayMode
        else metadata.preferredThinkingDisplayMode = mode
        return { ...session, metadata }
      }),
      ...(state.currentSessionId === event.sessionId ? { thinkingDisplayMode: mode } : {}),
    })
  })
  return () => { stopBridge?.(); stopChanges?.() }
}
