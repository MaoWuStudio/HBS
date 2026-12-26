// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react'
import { isBuiltinModuleId, type BuiltinModulesSnapshot } from '@shared/extensions/builtinModules'
import { usePrototypeText } from '@/i18n/usePrototypeText'

import { KEY_DEFAULTS, matchesShortcut, type WorkbenchCommandId } from '@shared/commands/workbenchKeyBindings'
export { KEY_DEFAULTS, matchesShortcut, type WorkbenchCommandId } from '@shared/commands/workbenchKeyBindings'

export function isWorkbenchCommandAvailable(id: WorkbenchCommandId, modules: BuiltinModulesSnapshot): boolean {
  const surface = id.startsWith('surface.') ? id.slice('surface.'.length) : ''
  return !isBuiltinModuleId(surface) || modules.modules[surface]
}
type Bindings = Partial<Record<WorkbenchCommandId, string>>
const STORAGE_KEY = 'hongbaoshu.frontend.shortcuts.v1'

function readRawBindings(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch { return {} }
}

function readBindings(): Bindings {
  const raw = readRawBindings()
  return Object.fromEntries(Object.entries(raw).filter(([id]) => id in KEY_DEFAULTS))
}

export interface HoldCommandHandlers extends ScopedHandler {
  readonly onPress: () => void
  readonly onRelease: () => void
}

function isShortcutStillHeldAfterKeyUp(event: KeyboardEvent, binding: string): boolean {
  if (!binding) return false
  const parts = binding.toLowerCase().split('+').map((part) => part.trim())
  const key = parts.pop()
  if (!key) return false
  const releasedKey = event.key === '+' ? 'plus' : event.key.toLowerCase()
  if (releasedKey === key) return false
  const needsControl = parts.includes('ctrl') || parts.includes('control')
  if (needsControl && !(event.ctrlKey || event.metaKey)) return false
  if (parts.includes('alt') && !event.altKey) return false
  if (parts.includes('shift') && !event.shiftKey) return false
  return true
}

function isFunctionKeyWithoutModifiers(event: KeyboardEvent): boolean {
  return /^F([1-9]|1[0-2])$/iu.test(event.key)
}

type ScopedHandler = { owner?: () => HTMLElement | null }
type Handler = (() => void) & ScopedHandler
function resolveTarget<T extends ScopedHandler>(stack: readonly T[] | undefined) {
  if (!stack?.length) return
  const active = document.activeElement
  const scoped = stack.filter(item => item.owner?.()?.closest('.hbs-composer')?.contains(active))
  if (scoped.length) return scoped.length === 1 ? scoped[0] : undefined
  if (active?.closest('input,textarea,[contenteditable=true]') && stack.some(item=>item.owner)) return
  if (stack.length === 1) return stack[0]
}
export function shortcutBlocked(event: KeyboardEvent) {
  return event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
    !!document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')
}

interface CommandContextValue {
  binding: (id: WorkbenchCommandId) => string
  setBinding: (id: WorkbenchCommandId, value: string) => void
  resetBindings: () => void
  execute: (id: WorkbenchCommandId) => void
  register: (id: WorkbenchCommandId, handler: Handler) => () => void
  registerHold: (id: WorkbenchCommandId, handlers: HoldCommandHandlers) => () => void
}
const CommandContext = createContext<CommandContextValue | null>(null)
const fallback: CommandContextValue = {
  binding: (id) => KEY_DEFAULTS[id].key,
  setBinding: () => {},
  resetBindings: () => {},
  execute: () => {},
  register: () => () => {},
  registerHold: () => () => {},
}

export function WorkbenchCommandsProvider({ children }: PropsWithChildren) {
  const [bindings, setBindings] = useState(readBindings)
  const handlers = useRef(new Map<WorkbenchCommandId, Handler[]>())
  const holdHandlers = useRef(new Map<WorkbenchCommandId, HoldCommandHandlers[]>())
  const activeHold = useRef<{ id: WorkbenchCommandId; entry: HoldCommandHandlers } | null>(null)
  const register = useCallback((id: WorkbenchCommandId, handler: Handler) => {
    const stack = handlers.current.get(id) ?? []
    handlers.current.set(id, [...stack, handler])
    return () => {
      const current = handlers.current.get(id)
      if (!current) return
      const next = current.filter((item) => item !== handler)
      if (next.length > 0) handlers.current.set(id, next)
      else handlers.current.delete(id)
    }
  }, [])
  const registerHold = useCallback((id: WorkbenchCommandId, entry: HoldCommandHandlers) => {
    const stack = holdHandlers.current.get(id) ?? []
    holdHandlers.current.set(id, [...stack, entry])
    return () => {
      const current = holdHandlers.current.get(id)
      if (!current) return
      const next = current.filter((item) => item !== entry)
      if (next.length > 0) holdHandlers.current.set(id, next)
      else holdHandlers.current.delete(id)
      if (activeHold.current?.entry === entry) { activeHold.current = null; entry.onRelease() }
    }
  }, [])
  const binding = useCallback((id: WorkbenchCommandId) => bindings[id] ?? KEY_DEFAULTS[id].key, [bindings])
  const execute = useCallback((id: WorkbenchCommandId) => {
    const stack = handlers.current.get(id)
    resolveTarget(stack)?.()
  }, [])
  const saveBindings = useCallback((next: Bindings, resetAll = false) => {
    try {
      const preserved = resetAll
        ? {}
        : Object.fromEntries(Object.entries(readRawBindings()).filter(([id]) => !(id in KEY_DEFAULTS)))
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...preserved, ...next }))
    } catch {
      // Keep the updated shortcuts active in memory even if localStorage is unavailable.
    }
    setBindings(next)
  }, [])
  useEffect(() => {
    const releaseActiveHold = () => {
      const held = activeHold.current
      if (!held) return
      activeHold.current = null
      held.entry.onRelease()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (shortcutBlocked(event)) return
      if (
        !event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && !isFunctionKeyWithoutModifiers(event)
        && event.target instanceof Element
        && event.target.closest('input, textarea, [contenteditable="true"]')
      ) {
        return
      }
      const matched = [...Object.keys(KEY_DEFAULTS) as WorkbenchCommandId[]].filter(id=>matchesShortcut(event,binding(id)))
      if (matched.length !== 1) return
      for (const [id, stack] of holdHandlers.current) {
        const holdEntry = resolveTarget(stack)
        if (holdEntry && matchesShortcut(event, binding(id))) {
          event.preventDefault()
          if (event.repeat || activeHold.current?.id === id) return
          if (activeHold.current) releaseActiveHold()
          activeHold.current = { id, entry: holdEntry }
          holdEntry.onPress()
          return
        }
      }
      if (event.repeat) return
      for (const [id, stack] of handlers.current) {
        const handler = resolveTarget(stack)
        if (handler && matchesShortcut(event, binding(id))) { event.preventDefault(); handler(); return }
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      const held = activeHold.current
      if (!held) return
      if (!isShortcutStillHeldAfterKeyUp(event, binding(held.id))) {
        releaseActiveHold()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', releaseActiveHold)
    return () => {
      releaseActiveHold()
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', releaseActiveHold)
    }
  }, [binding])
  const value = useMemo(() => ({
    binding, execute, register, registerHold,
    setBinding: (id: WorkbenchCommandId, key: string) => saveBindings({ ...bindings, [id]: key }),
    resetBindings: () => saveBindings({}, true),
  }), [binding, bindings, execute, register, registerHold, saveBindings])
  return <CommandContext.Provider value={value}>{children}</CommandContext.Provider>
}

export function useWorkbenchCommands() { return useContext(CommandContext) ?? fallback }

export function useWorkbenchCommand(id: WorkbenchCommandId, handler: Handler, enabled = true, owner?: { current: HTMLElement | null }) {
  const { register } = useWorkbenchCommands()
  const current = useRef(handler)
  current.current = handler
  useEffect(() => {
    if (!enabled) return
    return register(id, Object.assign(() => current.current(), owner ? {owner:()=>owner.current} : {}))
  }, [enabled, id, register, owner])
}

export function useWorkbenchHoldCommand(id: WorkbenchCommandId, handlers: HoldCommandHandlers, enabled = true) {
  const { registerHold } = useWorkbenchCommands()
  const current = useRef(handlers)
  current.current = handlers
  useEffect(() => {
    if (!enabled) return
    return registerHold(id, {
      ...(handlers.owner ? {owner:()=>current.current.owner?.() ?? null} : {}),
      onPress: () => current.current.onPress(),
      onRelease: () => current.current.onRelease(),
    })
  }, [enabled, id, registerHold])
}

export function ShortcutPreferences() {
  const uiText = usePrototypeText()
  const commands = useWorkbenchCommands()
  return <section className="shortcut-preferences">
    <p>{uiText('选择快捷键后按下新的组合键。Backspace 清除绑定。')}</p>
    {Object.entries(KEY_DEFAULTS).map(([id, item]) => <label key={id}>
      <span>{uiText(item.label)}</span>
      <input aria-label={uiText(item.label)} readOnly value={commands.binding(id as WorkbenchCommandId)}
        onKeyDown={(event) => {
          if (event.key === 'Tab') return
          event.preventDefault(); event.stopPropagation()
          if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return
          const value = event.key === 'Backspace' ? '' : [
            event.ctrlKey || event.metaKey ? 'Ctrl' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '',
            event.key === '+' ? 'Plus' : event.key.length === 1 ? event.key.toUpperCase() : event.key,
          ].filter(Boolean).join('+')
          commands.setBinding(id as WorkbenchCommandId, value)
        }} />
    </label>)}
    <button type="button" onClick={commands.resetBindings}>{uiText('恢复默认快捷键')}</button>
  </section>
}
