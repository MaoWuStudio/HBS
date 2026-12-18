// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Plus, RotateCcw } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import {
  getCapabilityRule, resolveCapabilityPolicy, setCapabilityRule,
  type CapabilityCatalog, type CapabilityItem, type CapabilityKind,
  type CapabilityRule, type CapabilityTiming,
} from '@shared/workspace/capabilityPolicy'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import { useI18n } from '@/i18n/I18nProvider'
import { ActionMenu } from '@/components/ui/ActionMenu'
import { SearchField } from '@/components/ui/SearchField'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import './WorkspaceCapabilities.css'

type Load = { catalog?: CapabilityCatalog; error?: string }
type Source = { editId?: string; collectionId?: string; workspaceId?: string; surface: string }

/** Cache a tab only inside its editor, root and surface. Never project a late answer into a different scope. */
export function useWorkspaceCapabilityCatalog({ editId, collectionId, workspaceId, surface }: Source, active?: CapabilityKind) {
  const [revision, setRevision] = useState(0)
  const scope = JSON.stringify([editId, collectionId, workspaceId, surface, revision])
  const [cache, setCache] = useState<{ scope: string; data: Partial<Record<CapabilityKind, Load>> }>()
  const [known, setKnown] = useState<CapabilityCatalog['surfaces']>([])
  const data = cache?.scope === scope ? cache.data : undefined
  const result = active && data?.[active]
  useEffect(() => {
    if (!editId) return
    const invalidate = () => setRevision(previous => previous + 1)
    const stops = [
      window.workbench.onAgentConfigurationChanged?.(invalidate),
      window.workbench.onExtensionsChanged?.(invalidate),
      window.workbench.onSkillPresentationChanged?.(invalidate),
      window.workbench.onMcpRuntimeUpdate?.(() => setCache(current => current?.data.mcp
        ? { ...current, data: { ...current.data, mcp: undefined } } : current)),
    ]
    return () => stops.forEach(stop => stop?.())
  }, [editId])
  useEffect(() => {
    if (!active || !editId || result) return
    let current = true
    const finish = (load: Load) => {
      if (!current) return
      if (load.catalog) setKnown(load.catalog.surfaces)
      setCache(previous => ({ scope, data: { ...(previous?.scope === scope ? previous.data : {}), [active]: load } }))
    }
    const read = window.workbench?.readWorkspaceCapabilities
    if (!read) finish({ error: '能力列表暂不可用' })
    else void read({ kind: active, collectionId, workspaceId, surface })
      .then(catalog => finish({ catalog }), reason => finish({ error: reason instanceof Error ? reason.message : String(reason) }))
    return () => { current = false }
  }, [active, collectionId, editId, result, scope, surface, workspaceId])
  const retry = () => {
    if (active && data) setCache({ scope, data: { ...data, [active]: undefined } })
  }
  return { data, known, retry }
}

interface PanelProps {
  skillActions?: { included: string[]; change: (ids: string[]) => void; create?: (file?: File) => void }
  kind: CapabilityKind
  catalog: ReturnType<typeof useWorkspaceCapabilityCatalog>
  surface: string
  selectSurface: (surface: string) => void
  roots: { id: string; name: string }[]
  workspaceId?: string
  selectRoot: (id: string) => void
  rules: readonly CapabilityRule[]
  change: (rules: CapabilityRule[]) => void
  busy: boolean
}

function timingText(kind: CapabilityKind, timing: CapabilityTiming) {
  if (kind === 'tool') return timing === 'start' ? '会话开始时提供参数' : '模型查找时提供参数'
  return timing === 'start' ? '会话开始时提供简介' : timing === 'lookup' ? '模型查找时提供简介' : '我选用时提供简介'
}

function CapabilityRow({ item, rules, surface, change, busy }: Pick<PanelProps, 'rules' | 'surface' | 'change' | 'busy'> & {
  item: CapabilityItem
}) {
  const text = useAgentToolsText()
  const { kind, id, timing, name } = item
  const rule = getCapabilityRule(rules, kind, id, surface)
  const enabled = item.enabled && rule?.enabled !== false
  const locked = busy || !item.enabled || item.locked
  const canChoose = item.enabled && !item.locked && timing !== undefined
  const timeButton = useRef<HTMLButtonElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const [menuSide, setMenuSide] = useState<'top' | 'bottom'>()
  const openMenu = (button: HTMLButtonElement) => {
    const panel = button.closest('[role="tabpanel"]')?.getBoundingClientRect()
    const rect = button.getBoundingClientRect()
    setMenuSide(panel && rect.top - panel.top > panel.bottom - rect.bottom ? 'top' : 'bottom')
  }
  const selected = rule?.timing ?? timing
  const choices: CapabilityTiming[] = kind === 'skill' ? ['start', 'lookup', 'manual'] : ['start', 'lookup']
  const update = (on: boolean, next?: CapabilityTiming) => {
    change(setCapabilityRule(rules, {
      kind, id, surface, ...(!on && { enabled: false }), ...(next && { timing: next }),
    }))
  }
  const labelFor = (value: CapabilityTiming) => text(item.mountedBody && value === 'start' ? '会话开始时提供正文' : timingText(kind, value))
  const showTime = canChoose && selected && labelFor(selected)
  return <div className="workspace-capability-row" data-capability-id={id} data-unavailable={!item.enabled || undefined}>
    <span className="workspace-capability-name" data-hbs-tooltip={id}>{name}</span>
    {showTime ? <button type="button" className="workspace-capability-time" data-local={!!rule?.timing || undefined}
      ref={timeButton} aria-haspopup="menu" aria-expanded={!!menuSide} disabled={locked || !enabled}
      aria-label={name + ' · ' + showTime} onClick={event => menuSide ? setMenuSide(undefined) : openMenu(event.currentTarget)}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); openMenu(event.currentTarget) }
      }}>
      <span>{showTime}</span><ChevronDown size={14} aria-hidden="true" />
    </button> : <span className="workspace-capability-mode">{text(item.reason ?? item.status ?? '—')}</span>}
    {canChoose && rule?.timing && <button type="button" className="workspace-capability-reset"
      disabled={busy} aria-label={name + ' · ' + text('恢复全局')}
      data-hbs-tooltip={text('恢复为「{{timing}}」', { timing: labelFor(timing) })}
      onClick={() => {
        update(enabled)
        const next = enabled ? timeButton : toggle
        next.current?.focus({ preventScroll: true })
      }}>
      <RotateCcw size={13} aria-hidden="true" />{text('恢复全局')}
    </button>}
    <button type="button" className="workspace-memory-switch" ref={toggle} role="switch" disabled={locked}
      aria-label={name} aria-checked={enabled} aria-description={item.reason && text(item.reason)}
      onClick={() => update(!enabled, rule?.timing)}><span /></button>
    {menuSide && timeButton.current && <ActionMenu name={name} side={menuSide} anchor={timeButton.current} screenLabel="提供给模型"
      onDismiss={() => setMenuSide(undefined)}
      items={choices.map(choice => ({
        label: labelFor(choice), checked: choice === selected, selection: 'single',
        shortcut: choice === timing ? text('全局') : undefined,
        click: () => update(enabled, choice === timing ? undefined : choice),
      }))} />}
  </div>
}

function CapabilityError({ error, retry }: { error: string; retry: () => void }) {
  const text = useAgentToolsText()
  return <div className="workspace-context-error" role="alert">
    <span>{text(error)}</span><button type="button" onClick={retry}>{text('重试')}</button>
  </div>
}

function AddSkill({ actions, items, busy }: {
  actions: NonNullable<PanelProps['skillActions']>; items: CapabilityItem[]; busy: boolean
}) {
  const text = useAgentToolsText()
  const input = useRef<HTMLInputElement>(null)
  const [anchor, setAnchor] = useState<HTMLButtonElement>()
  const [query, setQuery] = useState('')
  const available = items.filter(item => item.outsideScope)
  const matches = available.filter(item => (item.name + ' ' + item.id).toLowerCase().includes(query.trim().toLowerCase()))
  const dismiss = () => { setAnchor(undefined); anchor?.focus() }
  return <>
    <button type="button" className="workspace-skill-add" disabled={busy} aria-label={text('添加技能')}
      data-hbs-tooltip={text('添加技能')} aria-haspopup="dialog" aria-expanded={!!anchor}
      onClick={event => { setQuery(''); setAnchor(anchor ? undefined : event.currentTarget) }}><Plus size={16} /></button>
    <input type="file" hidden accept=".md,.markdown,.json" ref={input} onChange={event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (file && /\.(md|markdown|json)$/iu.test(file.name)) actions.create?.(file)
    }} />
    {anchor && <AnchoredPopup anchor={anchor} align="end" role="dialog" aria-label={text('添加技能')}
      initialFocus="button" className="workspace-skill-popup" style={{ width: 260, maxHeight: 360 }} onEscape={dismiss} onDismiss={() => setAnchor(undefined)}>
      {actions.create ? <>
        <button type="button" onClick={() => { dismiss(); actions.create?.() }}>{text('新建技能')}</button>
        <button type="button" onClick={() => { dismiss(); input.current?.click() }}>{text('导入技能')}</button>
      </> : <span>{text('保存工作区后可新建或导入技能')}</span>}
      <div>{text('添加已有技能')}</div>
      {available.length > 6 && <SearchField value={query} onValueChange={setQuery} aria-label={text('搜索')} placeholder={text('搜索')} />}
      {matches.map(item => {
        const checked = actions.included.includes(item.id)
        return <button type="button" key={item.id} aria-pressed={checked} data-hbs-tooltip={item.id}
          onClick={() => actions.change(checked ? actions.included.filter(id => id !== item.id) : [...actions.included, item.id])}>
          {item.name}{checked && <Check size={14} />}
        </button>
      })}
      {!matches.length && <span role="status">{text(query ? '没有匹配结果' : '没有可添加的技能')}</span>}
    </AnchoredPopup>}
  </>
}

export function WorkspaceCapabilityPanel({ kind, catalog, surface, selectSurface, roots, workspaceId, selectRoot, rules, change, busy, skillActions }: PanelProps) {
  const text = useAgentToolsText()
  const { t } = useI18n()
  const [search, setSearch] = useState('')
  const view = catalog.data?.[kind]
  const surfaces = view?.catalog?.surfaces ?? catalog.known
  const local = useMemo(() => resolveCapabilityPolicy([], rules, surface), [rules, surface])
  const items = useMemo(() => (view?.catalog?.items ?? []).map(item => {
    if (kind !== 'tool') return item.outsideScope && skillActions?.included.includes(item.id)
      ? { ...item, reason: '保存后纳入' } : item
    const translated = localizeTool(item.id, t).label
    const name = translated === item.id ? item.name : translated
    const locked = local?.tools[item.id] === 'off' && item.enabled &&
      getCapabilityRule(rules, kind, item.id, surface)?.enabled !== false
    return { ...item, name, ...(locked && { enabled: false, reason: '关联工具已停用' }) }
  }), [kind, local, rules, surface, t, view, skillActions])
  const query = search.trim().toLowerCase()
  const filtered = items.filter(item => query ? [item.id, item.name].join(' ').toLowerCase().includes(query)
    : !item.outsideScope || !skillActions || skillActions.included.includes(item.id))
  const enabled = filtered.filter(item => item.enabled && getCapabilityRule(rules, kind, item.id, surface)?.enabled !== false)
  return <div className="workspace-capabilities">
    <div className="workspace-capability-controls">
      {surfaces.length > 1 || surface !== 'chat' ? <ThemedSelect value={surface} disabled={busy}
        aria-label={text('工作面')} onChange={event => selectSurface(event.target.value)}>
        {!surfaces.some(entry => entry.id === surface) && <option disabled value={surface}>{text('工作面不可用')}</option>}
        {surfaces.map(entry => <option key={entry.id} value={entry.id}>{entry.id === 'chat' ? text(entry.name) : entry.name}</option>)}
      </ThemedSelect> : <span>{text('主对话')}</span>}
      {roots.length > 1 && <ThemedSelect aria-label={text('工作区路径')} value={workspaceId} disabled={busy} onChange={event => selectRoot(event.target.value)}>
        {roots.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </ThemedSelect>}
      {items.length > 0 && <SearchField shellClassName="workspace-capability-search" value={search} onValueChange={setSearch}
        aria-label={text('搜索')} placeholder={text('搜索')} />}
      {view?.catalog && filtered.length > 0 && <span className="workspace-capability-count">{text('{{count}} / {{total}} 已启用', { count: enabled.length, total: filtered.length })}</span>}
      {skillActions && <AddSkill actions={skillActions} items={items} busy={busy} />}
    </div>
    {view?.error ? <CapabilityError error={view.error} retry={catalog.retry} />
      : !view?.catalog || !filtered.length ? <div role="status" className="hbs-workspaceeditor-placeholder">
        {text(!view?.catalog ? '加载中…' : query ? '没有匹配结果' : '暂无可用项目')}
      </div> : <>
        <div className="workspace-capability-row workspace-capability-head">
          <span>{text(kind === 'skill' ? '技能' : kind === 'tool' ? '工具' : '服务')}</span>
          <span>{text(kind === 'mcp' ? '服务状态' : '提供给模型')}</span>
          <span>{text('启用')}</span>
        </div>
        {filtered.map(item => <CapabilityRow key={item.id} item={item} rules={rules} surface={surface} change={change} busy={busy} />)}
      </>}
  </div>
}

/** An estimate of the opening descriptions, separate from the inventory of files on disk. */
export function WorkspaceOpeningSkills({ catalog, surface, rules, roots, workspaceId }: Pick<PanelProps, 'catalog' | 'surface' | 'rules' | 'roots' | 'workspaceId'>) {
  const text = useAgentToolsText()
  const [open, setOpen] = useState(false)
  const view = catalog.data?.skill
  if (view?.error) return <CapabilityError error={view.error} retry={catalog.retry} />
  if (!view?.catalog?.items.length) return null
  const descriptions = view.catalog.items.filter(item => {
    const rule = getCapabilityRule(rules, 'skill', item.id, surface)
    return !item.mountedBody && item.enabled && rule?.enabled !== false && (rule?.timing ?? item.timing) === 'start'
  })
  const tokens = descriptions.every(item => item.descriptionTokens !== undefined)
    ? descriptions.reduce((sum, item) => sum + (item.descriptionTokens ?? 0), 0) : undefined
  const source = surface === 'chat' ? text('主对话') : view.catalog.surfaces.find(entry => entry.id === surface)?.name
  const directory = roots.length > 1 ? roots.find(entry => entry.id === workspaceId)?.name : null
  return <div className="workspace-context-group">
    <button type="button" className="workspace-context-row workspace-context-toggle workspace-opening-skills"
      aria-expanded={open} disabled={!descriptions.length} onClick={() => setOpen(!open)}>
      <span className="workspace-context-row-left">
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span>{text('开场技能简介')}</span>
        <span className="workspace-capability-count">{[source, directory].filter(Boolean).join(' · ')}</span>
      </span>
      <span className="workspace-context-row-tokens">{tokens === undefined ? '—' : '~' + tokens.toLocaleString() + ' tok'}</span>
    </button>
    {open && descriptions.length > 0 && <div className="workspace-context-items">
      {descriptions.map(item => <div key={item.id} className="workspace-context-item-main">
        <span className="workspace-context-item-name" data-hbs-tooltip={item.name}>{item.name}</span>
        <span className="workspace-context-row-tokens">{item.descriptionTokens === undefined ? '—' : '~' + item.descriptionTokens.toLocaleString()}</span>
      </div>)}
    </div>}
  </div>
}
