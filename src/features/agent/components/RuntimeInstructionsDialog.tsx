// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Copy, Download, Ellipsis, FileDown, History, Layers, ListRestart, RotateCcw, TextQuote, Upload, WrapText } from 'lucide-react'
import type { AgentContextPreview } from '@shared/agents/agentContextPreview'
import type { ModelTuningSettings, ModelTuningUpdate } from '@shared/prompts/modelTuning'
import { ActionMenu } from '@/components/ui/ActionMenu'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { ConfigurationTemplate } from '@/frontends/default/templates/ConfigurationTemplate'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { downloadAgentJson } from '../prototypeAgentResources'
import { exportPromptChoices, importPromptChoices, legacyRules, promptModelGroups, resetPrompts, restoreSections } from '../modelPromptCatalog'
import { modelFamilyName } from '../modelTuningPresentation'
import { ModelPromptBrowser } from './ModelPromptBrowser'
import './RuntimeInstructionsDialog.css'

export interface RuntimeInstructionsDialogProps {
  readonly mode: 'runtime' | 'model-tuning'
  readonly preview: Pick<AgentContextPreview, 'instructions' | 'model' | 'modelTuning' | 'stats'>
  readonly onChanged?: () => void
  readonly onClose: () => void
}

export function RuntimeInstructionsDialog({ mode, preview, onChanged, onClose }: RuntimeInstructionsDialogProps) {
  const uiText = usePrototypeText()
  useNativeSurfaceOverlay(true)
  const tuning = mode === 'model-tuning'
  const { instructions } = preview
  const [settings, setSettings] = useState<ModelTuningSettings | null>(null)
  const [family, setFamily] = useState('gpt')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [legacy, setLegacy] = useState(false)
  const existingRules = useMemo(() => legacyRules(settings), [settings])
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [hostId, setHostId] = useState<string | null>(null)
  const [wrap, setWrap] = useState(true)
  const [saving, setSaving] = useState(false)
  const [statusMessage, setStatusMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const loadVersion = useRef(0)
  const filePicker = useRef<HTMLInputElement>(null)
  const menuId = useId()
  const confirm = useScopedConfirmation({ settings, saving, family, expanded })
  const source = instructions.find(item => item.id === hostId) ?? instructions[0]
  const { copied, copy } = useCopyFeedback(source?.content ?? '')
  const title = uiText(tuning ? '模型强化提示词' : '运行时指令')
  const switchLabel = uiText('启用此宿主指令')
  const disabledHostIds = new Set(settings?.disabledHostPromptBlockIds)
  const globalEnabled = !disabledHostIds.has('model-tuning')
  const sourceEnabled = !!source?.blockId && !disabledHostIds.has(source.blockId)
  const busy = saving || !settings

  const reportError = useCallback((error: unknown) => {
    setStatusMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  }, [])
  useEffect(() => {
    async function load() {
      const version = ++loadVersion.current
      try {
        const next = await window.workbench?.getModelTuning?.()
        if (version === loadVersion.current && next) setSettings(next)
      } catch (failure) {
        if (version === loadVersion.current) reportError(failure)
      }
    }
    void load()
    const unsubscribe = window.workbench?.onAgentConfigurationChanged?.(load)
    return () => { loadVersion.current++; unsubscribe?.() }
  }, [reportError])

  const save = async (action: () => Promise<ModelTuningSettings>, notice?: string) => {
    if (busy) return
    setSaving(true)
    setStatusMessage(null)
    try {
      const next = await action()
      loadVersion.current++
      setSettings(next)
      if (notice) setStatusMessage({ tone: 'ok', text: notice })
      onChanged?.()
    } catch (failure) {
      reportError(failure)
    } finally {
      setSaving(false)
    }
  }
  const update = (patch: ModelTuningUpdate, notice?: string) => save(() => window.workbench.updateModelTuning(patch), notice)
  const toggleBlock = (id: string, enabled: boolean) => {
    const ids = new Set(disabledHostIds)
    if (enabled) ids.add(id)
    else ids.delete(id)
    void update({ disabledHostPromptBlockIds: [...ids] })
  }
  const reset = async (scope: 'model' | 'family' | 'all') => {
    const model = promptModelGroups.get(family)?.find(item => item.id === expanded)
    if (!settings || busy || (scope === 'model' && !model)) return
    const name = scope === 'model' ? model?.name ?? '' : modelFamilyName(family)
    const ok = await confirm('reset-prompts', {
      title: scope === 'all' ? uiText('恢复所有模型的默认设置？') : uiText('恢复 {{name}} 的默认设置？', { name }),
      body: scope === 'all' ? uiText('将开启全局开关和所有家族，各型号恢复跟随。其他运行时指令和自定义配置不变。')
        : scope === 'family' ? uiText('将开启该家族，各型号恢复跟随并使用默认段落。') : uiText('该型号将跟随家族开关并恢复默认段落。'),
      label: uiText('恢复'), zIndex: 155,
    }, next => next.settings === settings && next.family === family && next.expanded === expanded && !next.saving)
    if (ok) await update(resetPrompts(settings, scope === 'all' ? undefined : family, scope === 'model' ? model?.id : undefined), uiText('已恢复默认设置'))
  }
  const importFile = async (file: File) => {
    if (!settings || busy) return
    try {
      const raw = await file.text()
      const value: unknown = JSON.parse(raw)
      const patch = importPromptChoices(settings, value)
      if (!patch) {
        if (!value || typeof value !== 'object' || 'format' in value ||
          !['rules', 'enabledOfficialPromptIds', 'disabledHostPromptBlockIds', 'officialPromptPreferences'].some(key => Object.hasOwn(value, key))) {
          throw new Error(uiText('无法识别提示词设置文件。'))
        }
        const result = await window.workbench.validateModelTuningImport(raw)
        if (!result.ok) throw new Error(result.error)
      }
      const ok = await confirm('import-prompts', {
        title: uiText(patch ? '导入提示词设置？' : '导入完整配置？'),
        body: uiText(patch ? '将替换家族、型号和段落开关，保留其他配置。' : '此文件还可能修改运行时指令和自定义规则。'),
        label: uiText('导入'), zIndex: 155,
      }, next => next.settings === settings && !next.saving)
      if (!ok) return
      if (patch) await update(patch, uiText('已导入提示词设置'))
      else await save(async () => {
        const result = await window.workbench.importModelTuning(raw)
        if (!result.ok) throw new Error(result.error)
        return result.settings
      }, uiText('已导入调优配置'))
    } catch (failure) {
      reportError(failure instanceof SyntaxError ? uiText('无法识别提示词设置文件。') : failure)
    }
  }
  const exportFile = async (full: boolean) => {
    if (!settings || busy) return
    try {
      if (full) downloadAgentJson('hbs-model-tuning.json', JSON.parse(await window.workbench.exportModelTuning()))
      else downloadAgentJson('hbs-model-prompts.json', exportPromptChoices(settings))
    } catch (failure) { reportError(failure) }
  }
  const sections = anchor && settings && expanded && restoreSections(settings, expanded)
  const menu = anchor && <ActionMenu id={menuId} anchor={anchor} align="end" name={uiText('模型强化提示词操作')}
    screenLabel="模型强化提示词操作" onDismiss={() => setAnchor(null)} items={[
      ...(sections ? [{ label: uiText('恢复默认段落'), icon: <TextQuote size={15} />, click: () => void update(sections, uiText('已恢复默认设置')) }] : []),
      { label: uiText('恢复此型号默认设置'), disabled: !expanded, icon: <RotateCcw size={15} />, click: () => void reset('model') },
      { label: uiText('恢复此家族默认设置'), icon: <Layers size={15} />, click: () => void reset('family') },
      { label: uiText('恢复全部默认设置'), icon: <ListRestart size={15} />, click: () => void reset('all') },
      { label: uiText('导入提示词设置'), sep: true, icon: <Upload size={15} />, click: () => filePicker.current?.click() },
      { label: uiText('导出提示词设置'), icon: <Download size={15} />, click: () => void exportFile(false) },
      { label: uiText('导出完整配置'), icon: <FileDown size={15} />, click: () => void exportFile(true) },
      ...(!existingRules.length ? [] : [{ label: uiText('旧配置'), icon: <History size={15} />, sep: true, click: () => setLegacy(true) }]),
    ]} />
  return createPortal(
    <ConfigurationTemplate
      values={{ v: {
        edShow: true, edLabel: title, edCrumb: tuning ? null : title, edClose: onClose,
        edDocumentFill: true, edShowDoc: true,
      } }}
      slots={{
        EditorTag: () => tuning ? <div className="hbs-model-prompts-header">
          <strong>{title}</strong>
          <span className="hbs-runtime-dlg-switch hbs-model-prompts-master">
            {uiText('全局启用')}
            <button type="button" role="switch" aria-label={uiText('启用模型强化提示词')}
              aria-checked={globalEnabled} disabled={busy}
              className="hbs-runtime-dlg-switch-track" onClick={() => toggleBlock('model-tuning', globalEnabled)}>
              <span className="hbs-runtime-dlg-switch-thumb" />
            </button>
          </span>
          <button type="button" className="hbs-runtime-dlg-icon-btn" aria-label={uiText('更多操作')} aria-haspopup="menu"
            aria-expanded={!!anchor} aria-controls={anchor ? menuId : undefined} disabled={busy}
            onClick={event => setAnchor(anchor ? null : event.currentTarget)}>
            <Ellipsis size={18} aria-hidden="true" />
          </button>
          <input type="file" ref={filePicker} hidden accept=".json,application/json" onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void importFile(file)
          }} />
          {menu}
        </div> : null,
        EditorDocument: () => tuning ? (
          <ModelPromptBrowser settings={settings} family={family} expanded={expanded} onExpand={setExpanded}
            onFamily={id => { setExpanded(null); setFamily(id); setLegacy(false); setStatusMessage(null) }}
            legacy={legacy ? existingRules : []} onCloseLegacy={() => setLegacy(false)} onUpdate={update} saving={saving} status={statusMessage} />
        ) : (
          <div className="hbs-runtime-dlg" data-runtime-instructions-dialog="true">
            <nav className="hbs-runtime-dlg-nav" aria-label={title}>
              <div className="hbs-runtime-dlg-nav-group">
                <div className="hbs-runtime-dlg-nav-head">{uiText('宿主运行指令')}</div>
                {instructions.map(entry => {
                  const isEnabled = entry.enabled !== false && (!entry.blockId || !disabledHostIds.has(entry.blockId))
                  return (
                    <button key={entry.id} type="button" className="hbs-runtime-dlg-nav-item"
                      aria-pressed={source?.id === entry.id}
                      onClick={() => { setHostId(entry.id); setStatusMessage(null) }}
                    >
                      <span className="hbs-runtime-dlg-nav-item-name">{uiText(entry.title)}</span>
                      <span className={`hbs-runtime-dlg-nav-meta${!isEnabled ? ' is-off' : ''}`}>
                        {!isEnabled ? uiText('已停用') : `~${entry.estimatedTokens.toLocaleString()} tok`}
                      </span>
                    </button>
                  )
                })}
              </div>
            </nav>
            <div className="hbs-runtime-dlg-main">
              {source && (
                <>
                  <div className="hbs-runtime-dlg-toolbar">
                    <div className="hbs-runtime-dlg-toolbar-left">
                      <span className="hbs-runtime-dlg-toolbar-title">{uiText(source.title)}</span>
                      <span className="hbs-runtime-dlg-toolbar-sub">~{source.estimatedTokens.toLocaleString()} tok</span>
                    </div>
                    <div className="hbs-runtime-dlg-toolbar-right">
                      {source.toggleable && source.blockId && (
                        <span className="hbs-runtime-dlg-switch">
                          <span>{switchLabel}</span>
                          <button type="button" role="switch" aria-label={switchLabel}
                            aria-checked={sourceEnabled}
                            disabled={saving || !settings}
                            className="hbs-runtime-dlg-switch-track"
                            onClick={() => toggleBlock(source.blockId!, sourceEnabled)}
                          >
                            <span className="hbs-runtime-dlg-switch-thumb" />
                          </button>
                        </span>
                      )}
                      <button type="button" className="hbs-runtime-dlg-icon-btn" aria-label={uiText('自动换行')}
                        aria-pressed={wrap} onClick={() => setWrap(value => !value)}>
                        <WrapText size={14} aria-hidden="true" />
                      </button>
                      <button type="button" className="hbs-runtime-dlg-icon-btn"
                        aria-label={uiText(copied ? '已复制' : '复制原文')} disabled={!source.content}
                        onClick={() => { void copy(() => navigator.clipboard.writeText(source.content)) }}>
                        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                      </button>
                    </div>
                  </div>
                  <div className="hbs-runtime-dlg-body" key={source.id}>
                    {statusMessage && (
                      <div role="status" className={`hbs-runtime-dlg-banner ${statusMessage.tone === 'error' ? 'is-error' : 'is-ok'}`}>
                        {statusMessage.text}
                      </div>
                    )}
                    {source.blockId && (source.enabled === false || !sourceEnabled) && (
                      <div className="hbs-runtime-dlg-banner">
                        {uiText('当前块已被停用，不会计入运行时 Token，也不会发往模型。')}
                      </div>
                    )}
                    {source.content ? (
                      <pre className="hbs-runtime-dlg-source" data-wrap={wrap}>{source.content}</pre>
                    ) : (
                      <div className="hbs-runtime-dlg-hint">
                        {uiText('暂无内容')}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        ),
      }}
    />,
    document.body,
  )
}
