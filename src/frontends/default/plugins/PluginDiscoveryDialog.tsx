// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { chatSurfaces, useDiscoveryText } from '@/features/extensions/PluginScopeSelect'
import type { DiscoveryMode, PluginDiscoveryPreferences } from '@shared/extensions/pluginDiscovery'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { PluginMarketplaceCatalogEntry } from '@shared/extensions/pluginMarketplaceCatalog'

const split = (text: string) => text.split(/[,，]/u).map(item => item.trim()).filter(Boolean)
const editRules = (value: PluginDiscoveryPreferences) => value.rules.map(rule => ({
  id: rule.id, aliases: rule.aliases.join(', '), exclude: rule.exclude.join(', '), ignore: rule.ignore,
}))
export function PluginDiscoveryDialog({
  extensions,
  catalogEntries = [],
  onClose,
}: {
  extensions: readonly InstalledExtension[]
  catalogEntries?: readonly PluginMarketplaceCatalogEntry[]
  onClose: () => void
}) {
  const t = useDiscoveryText()
  const ui = useWorkbenchUi()
  const dialog = useRef<HTMLDialogElement>(null)
  const suggestionListId = useId()
  const idSuggestions = useMemo(() => {
    const items = new Map<string, string>()
    for (const ext of extensions) {
      if (ext.packageId) items.set(ext.packageId, ext.name)
      for (const tool of ext.contributes.tools ?? []) {
        if (tool.id && !items.has(tool.id)) items.set(tool.id, `${ext.name} · ${tool.id}`)
      }
    }
    for (const entry of catalogEntries) {
      if (!items.has(entry.id)) {
        const suffix = entry.author && entry.author.trim().toLowerCase() !== entry.name.trim().toLowerCase()
          ? ` (${entry.author})`
          : ''
        items.set(entry.id, `${entry.name}${suffix}`)
      }
    }
    return [...items.entries()].map(([id, label]) => ({ id, label }))
  }, [catalogEntries, extensions])
  const [value, setValue] = useState<PluginDiscoveryPreferences>()
  const [rules, setRules] = useState<ReturnType<typeof editRules>>([])
  const [surface, setSurface] = useState('')
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [reload, setReload] = useState(0)
  async function cancel() {
    if (busy) return
    if (!dirty || await ui.confirm({ title: t('放弃未保存的更改？', 'Discard changes?'),
      body: t('关闭后将保留先前的发现设置。', 'Closing keeps your previous discovery settings.'),
      label: t('放弃更改', 'Discard') })) onClose()
  }
  useNativeDialog(dialog, { onDismiss: () => { void cancel() } })
  useEffect(() => {
    let active = true
    setError(false)
    void (async () => {
      const result = await window.workbench.extensionsMarketplacePreferences?.()
      if (!active) return
      if (result?.ok) { setValue(result.value); setRules(editRules(result.value)) }
      else setError(true)
    })().catch(() => { if (active) setError(true) })
    return () => { active = false }
  }, [reload])
  async function save() {
    if (!value || busy) return
    setBusy(true)
    setError(false)
    try {
      const result = await window.workbench.extensionsMarketplacePreferences?.({ ...value,
        rules: rules.map(rule => ({ ...rule, aliases: split(rule.aliases), exclude: split(rule.exclude) })) })
      if (result?.ok) onClose()
      else setError(true)
    } catch { setError(true) } finally { setBusy(false) }
  }

  const toggle = (label: string, checked: boolean, change: (value: boolean) => void) =>
    <button type="button" className="hbs-plugins-switch" role="switch" aria-label={label} aria-checked={checked}
      onClick={() => { change(!checked); setDirty(true) }}><span className="hbs-plugins-switch-track"><span className="hbs-plugins-switch-thumb" /></span></button>
  const label = t('能力发现', 'Capability discovery')
  const options = { query: t('仅手动查询', 'Manual queries only'), suggest: t('仅提示高相关项', 'Suggest strong matches'),
    dynamic: t('动态展示已准入工具', 'Expose admitted tools when relevant') }
  return <dialog ref={dialog} className="hbs-discovery-dialog" aria-label={label}>
    <header><strong>{label}</strong><button type="button" className="hbs-plugins-icon-btn" aria-label={t('关闭', 'Close')} onClick={() => void cancel()}>×</button></header>
    {!value && !error && <p role="status">{t('加载中…', 'Loading…')}</p>}
    {value && <fieldset disabled={busy}>
      <label>{t('适用范围', 'Applies to')}<ThemedSelect value={surface} onChange={event => setSurface(event.target.value)}>
        <option value="">{t('默认', 'Default')}</option><option value="chat">{t('主对话', 'Chat')}</option>
        <option value="secretary">{t('秘书', 'Secretary')}</option>
        {chatSurfaces(extensions).map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </ThemedSelect></label>
      <label>{t('主动匹配', 'Suggestions')}<ThemedSelect value={surface ? value.surfaces[surface] ?? '' : value.mode} onChange={event => {
        const mode = event.target.value as DiscoveryMode | ''
        const surfaces = { ...value.surfaces }
        if (surface && mode) surfaces[surface] = mode
        else if (surface) delete surfaces[surface]
        setValue({ ...value, mode: surface || !mode ? value.mode : mode, surfaces })
        setDirty(true)
      }}>
        {surface && <option value="">{t('跟随默认', 'Inherit default')}</option>}
        {Object.entries(options).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
      </ThemedSelect></label>
      <p>{t('匹配仅在本机进行。动态展示会改变本轮工具声明，仍沿用现有授权。', 'Matching runs locally. Dynamic visibility changes the tool list for this turn and keeps existing permissions.')}</p>
      {([['marketplace', t('推荐包含本地市场', 'Include local marketplace suggestions')],
        ['reduceRepeats', t('减少重复提示', 'Reduce repeated suggestions')],
        ['autoSync', t('自动同步市场目录', 'Sync marketplace catalog automatically')]] as const).map(([key, title]) =>
        <label key={key}>{title}{toggle(title, value[key], next => setValue({ ...value, [key]: next }))}</label>)}
      <p>{t('以上开关适用于所有工作面。关闭同步仍可手动刷新，已安装插件的更新策略独立生效。', 'These switches apply to all surfaces. Manual refresh remains available. Installed plugins keep their own update policies.')}</p>
      <div className="hbs-discovery-rules"><strong>{t('匹配偏好', 'Match preferences')}</strong>
        <datalist id={suggestionListId}>
          {idSuggestions.map(item => <option key={item.id} value={item.id} label={item.label} />)}
        </datalist>
        {rules.map((rule, index) => <div key={index} className="hbs-discovery-rule">
          {([['id', t('工具、能力或市场 ID', 'Tool, capability or catalog ID')], ['aliases', t('别名，逗号分隔', 'Aliases, comma separated')], ['exclude', t('排除词，逗号分隔', 'Exclusions, comma separated')]] as const)
            .map(([key, title]) => <input key={key} list={key === 'id' ? suggestionListId : undefined} aria-label={title} placeholder={title} value={rule[key]} onChange={event => {
              setRules(rules.map((item, i) => i === index ? { ...item, [key]: event.target.value } : item))
              setDirty(true)
            }} />)}
          <label>{t('忽略', 'Ignore')}{toggle(t('忽略', 'Ignore'), rule.ignore, ignore =>
            setRules(rules.map((item, i) => i === index ? { ...item, ignore } : item)))}</label>
          <button type="button" className="hbs-plugins-icon-btn" onClick={() => { setRules(rules.filter((_, i) => i !== index)); setDirty(true) }}>{t('移除', 'Remove')}</button>
        </div>)}
        <button type="button" className="hbs-plugins-icon-btn" onClick={() => { setRules([...rules, { id: '', aliases: '', exclude: '', ignore: false }]); setDirty(true) }}>
          {t('添加匹配规则', 'Add matching rule')}</button>
      </div>
    </fieldset>}
    {error && <p role="alert">{t('无法读取或保存偏好，请检查 ID 是否为空或重复后重试。', 'Could not load or save preferences. Check for empty or duplicate IDs and retry.')}</p>}
    <footer>{!value && error && <button type="button" className="hbs-plugins-icon-btn" onClick={() => setReload(reload + 1)}>{t('重试', 'Retry')}</button>}
      <button type="button" disabled={!dirty || busy} className="hbs-plugins-add-btn" onClick={() => void save()}>{busy ? t('保存中…', 'Saving…') : t('保存', 'Save')}</button>
    </footer>
  </dialog>
}
