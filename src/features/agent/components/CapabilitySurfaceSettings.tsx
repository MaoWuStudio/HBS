// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  defaultCapabilityTiming, getCapabilityRule, setCapabilityRule,
  type CapabilityKind, type CapabilitySettings, type CapabilityTiming,
} from '@shared/workspace/capabilityPolicy'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import { useAgentToolsText } from '../useAgentToolsText'
import { CapabilityWorkspacePicker } from './CapabilityWorkspacePicker'
import { ShortcutPicker, SurfacePicker, TimingPicker, type ShortcutProps } from './CapabilityPickers'
import './CapabilitySurfaceSettings.css'

type Choice = { enabled: boolean; timing?: CapabilityTiming }
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Surface preferences restrict existing admission. They never edit the persona, plug-in or service grant. */
export function useCapabilitySurfaceEditor(kind: CapabilityKind, ids: readonly string[], {
  active = true, explicitOnly = false, manualOnly = false, initialCollectionId,
}: { active?: boolean; explicitOnly?: boolean; manualOnly?: boolean; initialCollectionId?: string } = {}) {
  const text = useAgentToolsText()
  const key = JSON.stringify(['capability', kind, ids])
  const [changes, setChanges] = useSectionDraft(key, () => new Map<string, Partial<Choice>>())
  const [saving, setSaving] = useSectionDraft(key + ':saving', false)
  const [saveError, setSaveError] = useSectionDraft<string | null>(key + ':error', null)
  const [settings, setSettings] = useState<CapabilitySettings>()
  const [readError, setReadError] = useState<string>()
  const [revision, refresh] = useState(0)
  const epoch = useRef(0)
  const supported = active && typeof window.workbench?.readCapabilitySettings === 'function'
  const [scopeDraft, setScopeDraft] = useSectionDraft<string[] | null | undefined>(key + ':scope',
    () => initialCollectionId ? [initialCollectionId] : undefined)
  const scopes = ids.map(id => settings?.scopes?.find(row => row.kind === kind && row.id === id)?.collectionIds ?? null)
  const savedScope = scopes.every(scope => JSON.stringify(scope) === JSON.stringify(scopes[0])) ? scopes[0] : undefined
  const scope = scopeDraft === undefined ? savedScope : scopeDraft
  const scopeDirty = scopeDraft !== undefined && JSON.stringify(scopeDraft) !== JSON.stringify(savedScope)
  const [places, setPlaces] = useSectionDraft<string[] | null | undefined>(key + ':surfaces', undefined)
  const prior = ids.map(id => settings?.surfaceScopes?.find(s => s.kind === kind && s.id === id)?.surfaceIds ?? null)
  const baseline = prior.every(value => JSON.stringify(value) === JSON.stringify(prior[0])) ? prior[0] : undefined
  const restricted = settings?.managed?.find(item => item.kind === kind && ids.includes(item.id) && item.availability === 'plugin')
  const allowed = settings?.surfaces.filter(surface => !restricted || surface.packageId === restricted.packageId) ?? []
  const surfaceDirty = places !== undefined && (JSON.stringify(places) !== JSON.stringify(baseline)
    || !!settings?.rules.some(rule => rule.kind === kind && ids.includes(rule.id) && rule.enabled === false && allowed.some(s => s.id === rule.surface)))
  const dirty = changes.size > 0 || scopeDirty || surfaceDirty
  const confirm = useScopedConfirmation({ key, changes, saving, scopeDraft, places })
  const defaultTiming = ids.length ? defaultCapabilityTiming(kind, ids[0]!, explicitOnly || manualOnly) : undefined
  useEffect(() => {
    if (!supported) return
    const read = () => {
      const current = ++epoch.current
      void window.workbench.readCapabilitySettings().then(snapshot => {
        if (epoch.current === current) { setSettings(snapshot); setReadError(undefined) }
      }, error => { if (epoch.current === current) setReadError(errorText(error)) })
    }
    read()
    const stop = window.workbench.onExtensionsChanged?.(read)
    const stopSkills = window.workbench.onSkillPresentationChanged?.(read)
    const stopWorkspaces = window.workbench.onWorkspaceCollectionsChanged?.(read)
    return () => { ++epoch.current; stop?.(); stopSkills?.(); stopWorkspaces?.() }
  }, [supported, revision])

  const rows = allowed.map(surface => {
    const rules = ids.map(id => getCapabilityRule(settings?.rules, kind, id, surface.id))
    const mounted = kind === 'skill' && surface.mountedSkillIds?.includes(ids[0]!)
    const excluded = kind === 'skill' && !!surface.mountedSkillIds && !mounted
    const saved: Choice = {
      enabled: !excluded && !rules.some(rule => rule?.enabled === false),
      timing: mounted ? rules[0]?.timing ?? 'start' : manualOnly ? 'manual' : defaultTiming && (rules[0]?.timing ?? defaultTiming),
    }
    const enabled = !excluded && (places === undefined ? saved.enabled && prior.every(list => !list || list.includes(surface.id)) : !places || places.includes(surface.id))
    const value = { ...saved, ...changes.get(surface.id), enabled }
    const update = (patch: Pick<Choice, 'timing'>) => {
      const next = { ...value, ...patch }
      setChanges(current => {
        const result = new Map(current)
        const edit: Partial<Choice> = {}
        if (next.timing !== saved.timing) edit.timing = next.timing
        if (Object.keys(edit).length) result.set(surface.id, edit)
        else result.delete(surface.id)
        return result
      })
      setSaveError(null)
    }
    return { surface, ...value, update, mounted, excluded }
  })
  const surfaceIds = places === undefined
    ? baseline === null && !rows.some(row => !row.enabled && !row.excluded) ? null
      : [...rows.filter(row => row.enabled).map(row => row.surface.id), ...(baseline ?? []).filter(id => !rows.some(row => row.surface.id === id))]
    : places
  const conflict = !!scope && !!surfaceIds && rows.some(row => row.enabled && row.surface.independent)
  const reset = () => { setChanges(new Map()); setScopeDraft(undefined); setPlaces(undefined); setSaveError(null) }
  const requestClose = async (close: () => void, otherChanges = false) => {
    if (saving) return
    if ((otherChanges || dirty) && !await confirm(key, {
      title: text('放弃未保存的更改？'), body: text('工作面设置尚未保存。'),
      label: text('放弃更改'), tone: 'danger', zIndex: 140,
    }, current => current.key === key && current.places === places && current.changes === changes && current.scopeDraft === scopeDraft && !current.saving)) return
    reset()
    close()
  }
  const save = async () => {
    if (!dirty) return true
    if (conflict && (scopeDirty || surfaceDirty)) { setSaveError(text('独立会话不属于所选工作区')); return false }
    if (scopeDraft?.length === 0) { setSaveError(text('请选择生效工作区')); return false }
    if (saving || !ids.length) return false
    setSaving(true)
    setSaveError(null)
    try {
      // Merge touched fields only, including when the same MCP service has several source IDs.
      const latest = await window.workbench.readCapabilitySettings()
      let rules = latest.rules.filter(rule => rule.kind === kind && ids.includes(rule.id))
      if (surfaceDirty) {
        const touched = new Set(rows.filter(row => !row.excluded).map(row => row.surface.id))
        rules = rules.flatMap(rule => touched.has(rule.surface) && rule.enabled === false
          ? rule.timing ? [{ ...rule, enabled: undefined }] : [] : [rule])
      }
      for (const [surface, patch] of changes) for (const id of ids) {
        const previous = getCapabilityRule(rules, kind, id, surface)
        const enabled = previous?.enabled
        const timing = patch.timing ?? previous?.timing
        rules = setCapabilityRule(rules, { kind, id, surface,
          ...(enabled === false ? { enabled } : {}),
          ...(timing && { timing }),
        })
      }
      const updated = await window.workbench.saveCapabilitySettings({ kind, ids: [...ids], rules,
        ...(surfaceDirty && { surfaceIds: places }),
        ...(scopeDirty && { collectionIds: scopeDraft }) })
      ++epoch.current
      setSettings(updated)
      setReadError(undefined)
      reset()
      return true
    } catch (error) {
      setSaveError(errorText(error))
      return false
    } finally { setSaving(false) }
  }
  return { kind, settings, rows, supported, surfaceIds, setPlaces, conflict, restricted, mixed: baseline === undefined && places === undefined,
    changes, setChanges, defaultTiming, manualOnly, readError, retry: () => refresh(value => value + 1),
    scope, setScope: (next: string[] | null | undefined) => { setScopeDraft(next); setSaveError(null) },
    saving, dirty, save, saveError, reset, requestClose }
}

type Editor = ReturnType<typeof useCapabilitySurfaceEditor>
type Shortcuts = ShortcutProps

export function CapabilitySurfaceSettings({ editor, shortcuts, disabled, externalSave, storage, directoryIds }: {
  editor: Editor; shortcuts?: Shortcuts; disabled?: boolean; externalSave?: boolean
  storage?: 'directory' | 'personal'
  directoryIds?: readonly string[]
}) {
  const text = useAgentToolsText()
  const panel = useRef<HTMLElement>(null)
  const lastControl = useRef<HTMLElement | null>(null)
  const returnFocus = useRef(false)
  const snapshot = useRef(editor.changes)
  // Saving disables/removes the focused action. Keep Escape and Tab on the
  // owning dialog without stealing focus if the user has already moved on.
  useLayoutEffect(() => {
    if (!returnFocus.current || editor.saving || disabled) return
    returnFocus.current = false
    const root = panel.current
    if (!root || document.activeElement !== document.body) return
    const control = lastControl.current
    const target = control && root.contains(control) && !control.matches(':disabled')
      ? control : root.querySelector<HTMLElement>('input:enabled,select:enabled')
    target?.focus({ preventScroll: true })
  }, [editor.saving, editor.dirty, disabled])
  if (!editor.supported) return null
  const { kind, rows, readError, defaultTiming, saving } = editor
  const busy = saving || !!disabled
  const scope = text('适用工作面')
  const enabled = rows.filter(row => row.enabled)
  const independent = !!enabled.length && enabled.every(row => row.surface.independent)
  const selectable = enabled.filter(row => row.timing && (!editor.manualOnly || row.mounted))
  const choices: CapabilityTiming[] = kind === 'skill' ? ['start', 'lookup', 'manual'] : ['start', 'lookup']
  const field = text(kind === 'skill' ? '何时提供简介' : '何时提供参数')
  const name = (row: Editor['rows'][number]) => row.surface.id === 'chat' ? text('主对话') :
    row.surface.packageId === 'hbs.secretary' ? text('个人秘书') : row.surface.name
  const timing = (targets: typeof rows) => {
    const first = targets[0]!
    const mixed = targets.some(row => row.timing !== first.timing)
    const labels = { start: kind === 'tool' ? text('会话开始时提供参数') : targets.every(row => row.mounted)
      ? text('开始时提供正文') : targets.some(row => row.mounted) ? text('会话开始时') : text('会话开始时提供简介'),
      lookup: kind === 'tool' ? text('模型查找时提供参数') : text('模型查找时提供简介'), manual: text('仅手动选用') }
    return <ThemedSelect value={mixed ? '' : first.timing} disabled={busy}
      aria-label={targets.length === 1 ? name(first) + ' · ' + field : text('统一提供时机')}
      onChange={event => {
        const next = choices.find(choice => choice === event.target.value)
        if (next) for (const row of targets) row.update({ timing: next })
      }}>
      {mixed && <option value="" disabled>{text('已分别设置')}</option>}
      {choices.map(choice => <option key={choice} value={choice}>{labels[choice]}</option>)}
    </ThemedSelect>
  }
  return <section ref={panel} className="hbs-capabilities" aria-label={scope} onChangeCapture={event => {
    if (event.target instanceof HTMLElement) lastControl.current = event.target
  }}>
    {readError && <div role="alert">{readError}<button type="button" onClick={editor.retry}>{text('重试')}</button></div>}
    {storage && <div className="hbs-scope-storage">{text(storage === 'directory' ? '项目技能 · 仅限文件所在目录' : '保存为个人技能')}</div>}
    {independent && !editor.scope ? <div className="hbs-scope"><span>{text('生效工作区')}</span>{text('独立会话')}</div> :
      editor.settings?.collections && (editor.settings.collections.length > 0 || editor.scope !== null) &&
      <CapabilityWorkspacePicker directoryOnly={!!directoryIds} collections={editor.settings.collections.filter(entry =>
        !directoryIds || directoryIds.includes(entry.id))} value={editor.scope} disabled={busy} onChange={editor.setScope} />}
    {!!rows.length && <div className="hbs-scope hbs-surface-choice">
      <span>{scope}</span>
      <SurfacePicker label={scope} mixed={editor.mixed} items={rows.map(row => ({
        id: row.surface.id, name: name(row), unavailable: row.excluded,
        hint: row.excluded ? text('此工作面未开放') : rows.some(other => row !== other && name(other) === name(row))
          ? row.surface.packageId : row.surface.independent ? text('独立会话') : undefined,
      }))} value={editor.surfaceIds} disabled={busy} commit={editor.setPlaces} restricted={!!editor.restricted}
        summary={editor.restricted && editor.surfaceIds === null && enabled.length === 1 ? text('仅{{name}}', { name: name(enabled[0]!) }) : undefined} />
    </div>}
    {editor.conflict && <div role="alert">{text('独立会话不属于所选工作区')}
      {!directoryIds && <button type="button" onClick={() => editor.setScope(null)}>{text('改为全部工作区')}</button>}
    </div>}
    {defaultTiming && !!enabled.length && <div className="hbs-scope hbs-timing">
      <span>{text('提供时机')}<FieldInfo label={text('提供时机说明')} hint={text(editor.manualOnly && !selectable.length
        ? '作者已关闭自动发现。手动选用时加入正文。' : enabled.some(row => row.mounted)
          ? '插件指定的技能可在会话开始时提供正文。' : kind === 'skill' ? '会话开始时仅附简介，使用时才读取正文。' : '模型查找时再提供完整参数。')} /></span>
      {!selectable.length ? text('仅手动选用') : timing(selectable)}
      {selectable.length > 1 && <div className="hbs-timing-each">
        <TimingPicker label={field} disabled={busy} onOpen={() => { snapshot.current = editor.changes }} cancel={() => editor.setChanges(snapshot.current)}>
          {selectable.map(row => <label key={row.surface.id}><span>{name(row)}
            {selectable.some(other => row !== other && name(other) === name(row)) && <small> · {row.surface.packageId}</small>}
          </span>{timing([row])}</label>)}
        </TimingPicker>
      </div>}
    </div>}
    {shortcuts && shortcuts.slots.length > 0 && <div className="hbs-scope hbs-shortcut-choice">
      <span>{text('快捷入口')}<FieldInfo label={text('快捷入口说明')} hint={text('只决定从哪里点选技能。使用时仍按目标工作面检查。')} /></span>
      <ShortcutPicker {...shortcuts} settings={editor.settings} surfaces={enabled.map(row => row.surface.id)} disabled={busy} />
    </div>}
    {editor.saveError && <div role="alert">{editor.saveError}</div>}
    {!externalSave && editor.dirty && <div className="hbs-capabilities-actions">
      <button type="button" disabled={busy} onClick={() => { returnFocus.current = true; editor.reset() }}>{text('取消')}</button>
      <button type="button" disabled={busy} onClick={() => { returnFocus.current = true; void editor.save() }}>{text(saving ? '保存中…' : '保存')}</button>
    </div>}
  </section>
}
