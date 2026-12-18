// SPDX-License-Identifier: MPL-2.0
import { bindTooltip, el, formatTimecodeUs, svgIcon } from '../dom.ts'
import { t } from '../i18n.ts'
import {
  CAMERA_PRESET_OPTIONS,
  CAPTION_STYLE_OPTIONS,
  LUT_OPTIONS,
  SEAM_TRANSITION_OPTIONS,
} from '../state.ts'
import type {
  StudioCompiledTimeline,
  StudioEditIntent,
  StudioIntentClip,
  StudioMotionCard,
  StudioMotionField,
  StudioSeamSpec,
  StudioSelection,
  StudioSubject,
} from '../types'

export interface InspectorCallbacks {
  readonly onClose: () => void
  readonly onLiveClipEffect: (clipId: string, patch: Partial<StudioIntentClip>) => void
  readonly onCommitDirectEdit: (input: {
    readonly pathKey: string
    readonly targetLabel: string
    readonly timecodeLabel: string
    readonly fromValue: unknown
    readonly toValue: unknown
    readonly fromLabel: string
    readonly toLabel: string
  }) => void
  readonly onLiveCaptionStyle: (styleId: string) => void
  readonly onResynthesizeTtsSentence: (sentenceId: string, newText: string, styleHint?: string) => Promise<void>
  readonly onLiveMotionCardChange: (cardId: string, params: Record<string, unknown>, tokenOverrides?: Record<string, string>) => void
  readonly onPatchMotionCardParams: (cardId: string, paramsPatch: Record<string, unknown>) => Promise<void>
  readonly onValidateMotionHtml: (html: string) => Promise<void>
  readonly onAuditionSeam: (seamTimeUs: number) => void
  readonly onAskAiForSelection: (comment: string) => void
}

export class InspectorView {
  readonly root: HTMLElement
  private readonly callbacks: InspectorCallbacks

  private open = false
  private selection: StudioSelection = null
  private intent: StudioEditIntent | null = null
  private compiled: StudioCompiledTimeline | null = null
  private cards: readonly StudioMotionCard[] = []
  private subjects: readonly StudioSubject[] = []
  private clipTab: 'frame' | 'color' | 'token' = 'frame'
  private subTab: 'style' | 'voice' = 'style'
  private cardTab: 'params' | 'tokens' | 'source' = 'params'

  constructor(callbacks: InspectorCallbacks) {
    this.callbacks = callbacks
    this.root = el('aside', {
      className: 'vs-inspector',
      'data-open': 'false',
      'aria-label': t('属性检查器'),
    })
    this.render()
  }

  setState(opts: {
    open?: boolean
    selection?: StudioSelection
    intent?: StudioEditIntent | null
    compiled?: StudioCompiledTimeline | null
    cards?: readonly StudioMotionCard[]
    subjects?: readonly StudioSubject[]
  }): void {
    if (opts.open !== undefined) {
      this.open = opts.open
      this.root.dataset.open = opts.open ? 'true' : 'false'
    }
    if (opts.selection !== undefined) this.selection = opts.selection
    if (opts.intent !== undefined) this.intent = opts.intent
    if (opts.compiled !== undefined) this.compiled = opts.compiled
    if (opts.cards !== undefined) this.cards = opts.cards
    if (opts.subjects !== undefined) this.subjects = opts.subjects
    this.render()
  }

  isOpen(): boolean {
    return this.open
  }

  private renderSliderRow(opts: {
    label: string
    min: number
    max: number
    step: number
    value: number
    unit?: string
    onLive: (next: number) => void
    onCommit: (from: number, to: number) => void
  }): HTMLElement {
    let startVal = opts.value
    const readout = el('span', { className: 'mono muted' }, `${opts.value.toFixed(opts.step < 1 ? 2 : 0)}${opts.unit ?? ''}`)
    const input = el('input', {
      type: 'range',
      className: 'vs-range',
      min: String(opts.min),
      max: String(opts.max),
      step: String(opts.step),
      value: String(opts.value),
      'aria-label': opts.label,
    })
    input.onpointerdown = () => {
      startVal = Number(input.value)
    }
    input.oninput = () => {
      const val = Number(input.value)
      readout.textContent = `${val.toFixed(opts.step < 1 ? 2 : 0)}${opts.unit ?? ''}`
      opts.onLive(val)
    }
    input.onchange = () => {
      const val = Number(input.value)
      if (Math.abs(val - startVal) > 1e-6) {
        opts.onCommit(startVal, val)
        startVal = val
      }
    }
    return el(
      'div',
      { className: 'vs-insp-row' },
      el('div', { className: 'vs-insp-row-head' }, el('span', null, opts.label), readout),
      input,
    )
  }

  private renderClipInspector(clip: StudioIntentClip): HTMLElement {
    const seg = this.compiled?.videoSegments.find(s => s.clipId === clip.clipId)
    const tc = formatTimecodeUs(seg?.outputStartUs ?? 0)

    const tabs: Array<{ id: 'frame' | 'color' | 'token'; label: string }> = [
      { id: 'frame', label: t('画面') },
      { id: 'color', label: t('调色与声音') },
      { id: 'token', label: t('主体令牌') },
    ]
    const tablist = el('div', { className: 'vs-tablist vs-insp-tabs', role: 'tablist' })
    for (const tab of tabs) {
      const btn = el(
        'button',
        { type: 'button', role: 'tab', className: 'vs-tab', 'aria-selected': this.clipTab === tab.id ? 'true' : 'false' },
        tab.label,
      )
      btn.onclick = () => {
        this.clipTab = tab.id
        this.render()
      }
      tablist.append(btn)
    }

    const panel = el('div', { className: 'vs-insp-body' })

    if (this.clipTab === 'frame') {
      const camGrid = el('div', { className: 'vs-pill-grid' })
      for (const preset of CAMERA_PRESET_OPTIONS) {
        const active = clip.cameraPreset === preset.id
        const btn = el('button', { type: 'button', className: `vs-choice-pill${active ? ' is-active' : ''}` }, t(preset.name))
        btn.onclick = () => {
          const prev = clip.cameraPreset
          const prevOption = CAMERA_PRESET_OPTIONS.find(p => p.id === prev)
          this.callbacks.onLiveClipEffect(clip.clipId, { cameraPreset: preset.id })
          this.callbacks.onCommitDirectEdit({
            pathKey: `clip.${clip.clipId}.cameraPreset`,
            targetLabel: t('片段运镜'),
            timecodeLabel: tc,
            fromValue: prev,
            toValue: preset.id,
            fromLabel: prevOption ? t(prevOption.name) : prev,
            toLabel: t(preset.name),
          })
        }
        camGrid.append(btn)
      }

      panel.append(
        el('div', { className: 'vs-insp-section-title' }, t('预设运镜')),
        camGrid,
        this.renderSliderRow({
          label: t('缩放倍率'),
          min: 1,
          max: 2.2,
          step: 0.02,
          value: clip.zoomScale,
          unit: 'x',
          onLive: v => this.callbacks.onLiveClipEffect(clip.clipId, { zoomScale: v }),
          onCommit: (fromVal, toVal) =>
            this.callbacks.onCommitDirectEdit({
              pathKey: `clip.${clip.clipId}.zoomScale`,
              targetLabel: t('画面缩放'),
              timecodeLabel: tc,
              fromValue: fromVal,
              toValue: toVal,
              fromLabel: `${fromVal.toFixed(2)}x`,
              toLabel: `${toVal.toFixed(2)}x`,
            }),
        }),
        this.renderSliderRow({
          label: t('变速'),
          min: 0.5,
          max: 2,
          step: 0.05,
          value: clip.speed,
          unit: 'x',
          onLive: v => this.callbacks.onLiveClipEffect(clip.clipId, { speed: v }),
          onCommit: (fromVal, toVal) =>
            this.callbacks.onCommitDirectEdit({
              pathKey: `clip.${clip.clipId}.speed`,
              targetLabel: t('片段变速'),
              timecodeLabel: tc,
              fromValue: fromVal,
              toValue: toVal,
              fromLabel: `${fromVal.toFixed(2)}x`,
              toLabel: `${toVal.toFixed(2)}x`,
            }),
        }),
      )

      if (this.intent?.aspect === '9:16_dual') {
        panel.append(
          this.renderSliderRow({
            label: t('双屏上屏比例'),
            min: 0.2,
            max: 0.55,
            step: 0.01,
            value: clip.dualScreenSplitRatio ?? 0.35,
            onLive: v => this.callbacks.onLiveClipEffect(clip.clipId, { dualScreenSplitRatio: v }),
            onCommit: (fromVal, toVal) =>
              this.callbacks.onCommitDirectEdit({
                pathKey: `clip.${clip.clipId}.dualScreenSplitRatio`,
                targetLabel: t('双屏分割线'),
                timecodeLabel: tc,
                fromValue: fromVal,
                toValue: toVal,
                fromLabel: `${Math.round(fromVal * 100)}%`,
                toLabel: `${Math.round(toVal * 100)}%`,
              }),
          }),
        )
      }
    } else if (this.clipTab === 'color') {
      const lutGrid = el('div', { className: 'vs-pill-grid' })
      const currentLut = clip.lutId ?? 'none'
      const prevLutOption = LUT_OPTIONS.find(item => item.id === currentLut)
      for (const lut of LUT_OPTIONS) {
        const active = currentLut === lut.id
        const btn = el('button', { type: 'button', className: `vs-choice-pill${active ? ' is-active' : ''}` }, t(lut.name))
        btn.onclick = () => {
          const nextLut = lut.id === 'none' ? null : lut.id
          this.callbacks.onLiveClipEffect(clip.clipId, { lutId: nextLut, lutIntensity: nextLut ? Math.max(0.7, clip.lutIntensity) : 0 })
          this.callbacks.onCommitDirectEdit({
            pathKey: `clip.${clip.clipId}.lutId`,
            targetLabel: t('调色 LUT'),
            timecodeLabel: tc,
            fromValue: clip.lutId,
            toValue: nextLut,
            fromLabel: prevLutOption ? t(prevLutOption.name) : currentLut,
            toLabel: t(lut.name),
          })
        }
        lutGrid.append(btn)
      }

      const chromaEnabled = Boolean(clip.chromaKey)
      const chromaToggle = el('input', { type: 'checkbox', checked: chromaEnabled })
      chromaToggle.onchange = () => {
        const nextCk = chromaToggle.checked ? { color: '#00d600', similarity: 0.3, blend: 0.1 } : undefined
        this.callbacks.onLiveClipEffect(clip.clipId, { chromaKey: nextCk })
        this.callbacks.onCommitDirectEdit({
          pathKey: `clip.${clip.clipId}.chromaKey`,
          targetLabel: t('绿幕抠像'),
          timecodeLabel: tc,
          fromValue: clip.chromaKey ?? null,
          toValue: nextCk ?? null,
          fromLabel: chromaEnabled ? t('开启') : t('关闭'),
          toLabel: nextCk ? t('开启') : t('关闭'),
        })
      }

      const denoiseToggle = el('input', { type: 'checkbox', checked: clip.voiceDenoise })
      denoiseToggle.onchange = () => {
        this.callbacks.onLiveClipEffect(clip.clipId, { voiceDenoise: denoiseToggle.checked })
        this.callbacks.onCommitDirectEdit({
          pathKey: `clip.${clip.clipId}.voiceDenoise`,
          targetLabel: t('人声降噪'),
          timecodeLabel: tc,
          fromValue: clip.voiceDenoise,
          toValue: denoiseToggle.checked,
          fromLabel: clip.voiceDenoise ? t('开') : t('关'),
          toLabel: denoiseToggle.checked ? t('开') : t('关'),
        })
      }

      panel.append(
        el('div', { className: 'vs-insp-section-title' }, t('3D LUT 调色预设')),
        lutGrid,
        this.renderSliderRow({
          label: t('LUT 强度'),
          min: 0,
          max: 1,
          step: 0.05,
          value: clip.lutIntensity,
          onLive: v => this.callbacks.onLiveClipEffect(clip.clipId, { lutIntensity: v }),
          onCommit: (fromVal, toVal) =>
            this.callbacks.onCommitDirectEdit({
              pathKey: `clip.${clip.clipId}.lutIntensity`,
              targetLabel: t('LUT 强度'),
              timecodeLabel: tc,
              fromValue: fromVal,
              toValue: toVal,
              fromLabel: `${Math.round(fromVal * 100)}%`,
              toLabel: `${Math.round(toVal * 100)}%`,
            }),
        }),
        this.renderSliderRow({
          label: t('曝光'),
          min: -1,
          max: 1,
          step: 0.05,
          value: clip.exposure,
          onLive: v => this.callbacks.onLiveClipEffect(clip.clipId, { exposure: v }),
          onCommit: (fromVal, toVal) =>
            this.callbacks.onCommitDirectEdit({
              pathKey: `clip.${clip.clipId}.exposure`,
              targetLabel: t('曝光'),
              timecodeLabel: tc,
              fromValue: fromVal,
              toValue: toVal,
              fromLabel: fromVal.toFixed(2),
              toLabel: toVal.toFixed(2),
            }),
        }),
        this.renderSliderRow({
          label: t('对比度'),
          min: -0.5,
          max: 0.8,
          step: 0.05,
          value: clip.contrast,
          onLive: v => this.callbacks.onLiveClipEffect(clip.clipId, { contrast: v }),
          onCommit: (fromVal, toVal) =>
            this.callbacks.onCommitDirectEdit({
              pathKey: `clip.${clip.clipId}.contrast`,
              targetLabel: t('对比度'),
              timecodeLabel: tc,
              fromValue: fromVal,
              toValue: toVal,
              fromLabel: fromVal.toFixed(2),
              toLabel: toVal.toFixed(2),
            }),
        }),
        this.renderSliderRow({
          label: t('色温'),
          min: -1,
          max: 1,
          step: 0.05,
          value: clip.temperature,
          onLive: v => this.callbacks.onLiveClipEffect(clip.clipId, { temperature: v }),
          onCommit: (fromVal, toVal) =>
            this.callbacks.onCommitDirectEdit({
              pathKey: `clip.${clip.clipId}.temperature`,
              targetLabel: t('色温'),
              timecodeLabel: tc,
              fromValue: fromVal,
              toValue: toVal,
              fromLabel: fromVal.toFixed(2),
              toLabel: toVal.toFixed(2),
            }),
        }),
        this.renderSliderRow({
          label: t('音频增益'),
          min: -24,
          max: 12,
          step: 1,
          value: clip.volumeDb,
          unit: ' dB',
          onLive: v => this.callbacks.onLiveClipEffect(clip.clipId, { volumeDb: v }),
          onCommit: (fromVal, toVal) =>
            this.callbacks.onCommitDirectEdit({
              pathKey: `clip.${clip.clipId}.volumeDb`,
              targetLabel: t('音频增益'),
              timecodeLabel: tc,
              fromValue: fromVal,
              toValue: toVal,
              fromLabel: `${fromVal} dB`,
              toLabel: `${toVal} dB`,
            }),
        }),
        el('label', { className: 'vs-checkbox-row' }, chromaToggle, el('span', null, t('启用绿幕 HSV 抠像 + 溢色抑制'))),
        el('label', { className: 'vs-checkbox-row' }, denoiseToggle, el('span', null, t('启用人声清噪处理'))),
      )
    } else {
      panel.append(
        el('p', { className: 'vs-empty' }, t('片段自动继承当前项目绑定的主体色板；在动效卡中可单独覆盖 --motion-primary 与底板色。')),
      )
    }

    return el('div', { className: 'vs-insp-content' }, tablist, panel)
  }

  private renderSubtitleInspector(): HTMLElement {
    const currentStyle = this.intent?.captionStyle ?? 'clear'
    const tabs: Array<{ id: 'style' | 'voice'; label: string }> = [
      { id: 'style', label: t('文案与花字') },
      { id: 'voice', label: t('分句声纹') },
    ]
    const tablist = el('div', { className: 'vs-tablist vs-insp-tabs', role: 'tablist' })
    for (const tab of tabs) {
      const btn = el(
        'button',
        { type: 'button', role: 'tab', className: 'vs-tab', 'aria-selected': this.subTab === tab.id ? 'true' : 'false' },
        tab.label,
      )
      btn.onclick = () => {
        this.subTab = tab.id
        this.render()
      }
      tablist.append(btn)
    }

    const panel = el('div', { className: 'vs-insp-body' })
    if (this.subTab === 'style') {
      const grid = el('div', { className: 'vs-pill-grid' })
      const prevStyleOption = CAPTION_STYLE_OPTIONS.find(item => item.id === currentStyle)
      for (const style of CAPTION_STYLE_OPTIONS) {
        const active = style.id === currentStyle
        const btn = el('button', { type: 'button', className: `vs-choice-pill${active ? ' is-active' : ''}` }, t(style.name))
        btn.onclick = () => {
          this.callbacks.onLiveCaptionStyle(style.id)
          this.callbacks.onCommitDirectEdit({
            pathKey: 'captionStyle',
            targetLabel: t('全局花字样式'),
            timecodeLabel: '',
            fromValue: currentStyle,
            toValue: style.id,
            fromLabel: prevStyleOption ? t(prevStyleOption.name) : currentStyle,
            toLabel: t(style.name),
          })
        }
        grid.append(btn)
      }
      panel.append(
        el('div', { className: 'vs-insp-section-title' }, t('本地免费花字（0 VIP 卡导出）')),
        grid,
        el('p', { className: 'vs-empty' }, t('全部 6 套花字均由前端与剪映草稿非 VIP 原生属性 1:1 渲染，导出不触发会员付费墙。')),
      )
    } else {
      const sentences = this.intent?.spineSource.kind === 'chunked_tts' ? this.intent.spineSource.sentences : []
      if (!sentences.length) {
        panel.append(el('p', { className: 'vs-empty' }, t('当前项目不是分句声纹（chunked_tts）模式。在时政/知识配方下可双击任意台词 2 秒重配。')))
      } else {
        const sel = this.selection
        const targetSent =
          (sel?.kind === 'subtitle' && sel.sentenceId
            ? sentences.find(s => s.sentenceId === sel.sentenceId)
            : null) ?? sentences[0]!
        const textArea = el('textarea', { className: 'vs-textarea', rows: 3, 'aria-label': t('台词文本') })
        textArea.value = targetSent.text
        const resynthBtn = el('button', { type: 'button', className: 'btn btn-sm btn-primary' }, svgIcon('mic', 12), t('用本人声纹重算本句'))
        resynthBtn.onclick = () => {
          const nextText = textArea.value.trim()
          if (nextText) void this.callbacks.onResynthesizeTtsSentence(targetSent.sentenceId, nextText, targetSent.styleHint)
        }
        panel.append(
          el('div', { className: 'vs-insp-section-title' }, t('声纹：{{voiceId}}', { voiceId: targetSent.voiceProfileId })),
          textArea,
          resynthBtn,
        )
      }
    }
    return el('div', { className: 'vs-insp-content' }, tablist, panel)
  }

  private renderMotionField(card: StudioMotionCard, field: StudioMotionField): HTMLElement {
    const currentParams: Record<string, unknown> = { ...card.params }
    const val = currentParams[field.key] ?? ('default' in field ? field.default : '')
    const fieldLabel = t(field.label)

    const applyPatch = (nextVal: unknown, commit: boolean) => {
      const nextParams = { ...card.params, [field.key]: nextVal }
      this.callbacks.onLiveMotionCardChange(card.cardId, nextParams)
      if (commit) {
        void this.callbacks.onPatchMotionCardParams(card.cardId, { [field.key]: nextVal })
      }
    }

    if (field.type === 'text') {
      const input = field.multiline
        ? el('textarea', { className: 'vs-textarea', rows: 3, 'aria-label': fieldLabel })
        : el('input', { type: 'text', className: 'vs-input', value: String(val ?? ''), 'aria-label': fieldLabel })
      if (field.multiline) (input as HTMLTextAreaElement).value = String(val ?? '')
      input.oninput = () => applyPatch(input.value, false)
      input.onchange = () => applyPatch(input.value, true)
      return el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, fieldLabel), input)
    }

    if (field.type === 'range' || field.type === 'number') {
      const numVal = typeof val === 'number' && Number.isFinite(val) ? val : field.default
      if (field.type === 'range') {
        return this.renderSliderRow({
          label: fieldLabel,
          min: field.min,
          max: field.max,
          step: field.step ?? 0.05,
          value: numVal,
          unit: field.unit,
          onLive: v => applyPatch(v, false),
          onCommit: (_fromVal, toVal) => applyPatch(toVal, true),
        })
      }
      const numInput = el('input', {
        type: 'number',
        className: 'vs-input mono',
        min: String(field.min),
        max: String(field.max),
        step: String(field.step ?? 1),
        value: String(numVal),
        'aria-label': fieldLabel,
      })
      numInput.onchange = () => applyPatch(Number(numInput.value), true)
      return el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, fieldLabel), numInput)
    }

    if (field.type === 'boolean') {
      const cb = el('input', { type: 'checkbox', checked: Boolean(val) })
      cb.onchange = () => applyPatch(cb.checked, true)
      return el('label', { className: 'vs-checkbox-row' }, cb, el('span', null, fieldLabel))
    }

    if (field.type === 'select') {
      const sel = el(
        'select',
        { className: 'vs-select', 'aria-label': fieldLabel },
        ...field.options.map(opt => el('option', { value: opt.value, selected: String(val) === opt.value }, t(opt.label))),
      )
      sel.onchange = () => applyPatch(sel.value, true)
      return el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, fieldLabel), sel)
    }

    if (field.type === 'color' || field.type === 'colorToken') {
      const colorInput = el('input', { type: 'text', className: 'vs-input mono', value: String(val ?? ''), 'aria-label': fieldLabel })
      colorInput.onchange = () => applyPatch(colorInput.value, true)
      return el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, fieldLabel), colorInput)
    }

    if (field.type === 'table') {
      const rows: Record<string, string | number>[] = Array.isArray(val)
        ? val.map(item => ({ ...(item as Record<string, string | number>) }))
        : field.default.map(item => ({ ...item }))

      const tableWrap = el('div', { className: 'vs-schema-table' })
      rows.forEach((row, rIdx) => {
        const rowEl = el('div', { className: 'vs-schema-tr' })
        for (const col of field.columns) {
          const colLabel = t(col.label)
          const cellVal = row[col.key] ?? (col.kind === 'number' ? 0 : '')
          const cellInput = el('input', {
            type: col.kind === 'number' ? 'number' : 'text',
            className: 'vs-input vs-schema-cell',
            value: String(cellVal),
            placeholder: colLabel,
            'aria-label': t('{{field}} 第 {{row}} 行 {{column}}', { field: fieldLabel, row: rIdx + 1, column: colLabel }),
          })
          cellInput.onchange = () => {
            const nextRows = rows.map((r, idx) =>
              idx === rIdx ? { ...r, [col.key]: col.kind === 'number' ? Number(cellInput.value) || 0 : cellInput.value } : r,
            )
            applyPatch(nextRows, true)
          }
          rowEl.append(cellInput)
        }
        const delBtn = bindTooltip(
          el('button', { type: 'button', className: 'btn btn-icon', disabled: rows.length <= 1, 'aria-label': t('删除行') }, svgIcon('trash', 11)),
          t('删除此行数据'),
        )
        delBtn.onclick = () => {
          const nextRows = rows.filter((_, idx) => idx !== rIdx)
          applyPatch(nextRows, true)
        }
        rowEl.append(delBtn)
        tableWrap.append(rowEl)
      })

      const addRowBtn = el('button', { type: 'button', className: 'btn btn-sm btn-secondary' }, svgIcon('plus', 11), t('新增一行'))
      addRowBtn.onclick = () => {
        const blank: Record<string, string | number> = {}
        for (const col of field.columns) {
          blank[col.key] = col.kind === 'number' ? 100 : t('新条目')
        }
        applyPatch([...rows, blank], true)
      }

      return el(
        'div',
        { className: 'vs-field' },
        el('div', { className: 'vs-insp-row-head' }, el('span', { className: 'vs-field-label' }, fieldLabel), addRowBtn),
        tableWrap,
      )
    }

    return el('div', { className: 'muted' }, `${fieldLabel} (${field.type})`)
  }

  private renderMotionCardInspector(card: StudioMotionCard): HTMLElement {
    const tabs: Array<{ id: 'params' | 'tokens' | 'source'; label: string }> = [
      { id: 'params', label: t('参数') },
      { id: 'tokens', label: t('品牌令牌') },
      { id: 'source', label: t('源码') },
    ]
    const tablist = el('div', { className: 'vs-tablist vs-insp-tabs', role: 'tablist' })
    for (const tab of tabs) {
      const btn = el(
        'button',
        { type: 'button', role: 'tab', className: 'vs-tab', 'aria-selected': this.cardTab === tab.id ? 'true' : 'false' },
        tab.label,
      )
      btn.onclick = () => {
        this.cardTab = tab.id
        this.render()
      }
      tablist.append(btn)
    }

    const panel = el('div', { className: 'vs-insp-body' })
    if (this.cardTab === 'params') {
      for (const field of card.schema.fields) {
        panel.append(this.renderMotionField(card, field))
      }
    } else if (this.cardTab === 'tokens') {
      const palette = this.subjects.filter(s => s.c1)
      const swGrid = el('div', { className: 'vs-pill-grid' })
      for (const sub of palette) {
        const sw = el('span', { className: 'vs-subject-swatch' })
        if (sub.c1) sw.style.background = sub.c1
        const btn = el('button', { type: 'button', className: 'vs-choice-pill' }, sw, sub.name)
        btn.onclick = () => {
          const nextTokens: Record<string, string> = {
            ...(sub.c1 ? { '--motion-primary': sub.c1 } : {}),
            ...(sub.c2 ? { '--motion-surface': sub.c2 } : {}),
          }
          this.callbacks.onLiveMotionCardChange(card.cardId, { ...card.params }, nextTokens)
        }
        swGrid.append(btn)
      }
      const primaryInput = el('input', {
        type: 'text',
        className: 'vs-input mono',
        value: card.tokenOverrides['--motion-primary'] ?? '',
        placeholder: t('例如 #B0542F（留空继承主题）'),
        'aria-label': t('--motion-primary 覆盖色'),
      })
      primaryInput.onchange = () => {
        const val = primaryInput.value.trim()
        const nextTokens = { ...card.tokenOverrides }
        if (val) nextTokens['--motion-primary'] = val
        else delete nextTokens['--motion-primary']
        this.callbacks.onLiveMotionCardChange(card.cardId, { ...card.params }, nextTokens)
      }
      panel.append(
        el('div', { className: 'vs-insp-section-title' }, t('主体设计令牌一键注入')),
        palette.length ? swGrid : el('p', { className: 'vs-empty' }, t('工作区暂未绑定带色板主体，可直接填写下方令牌覆盖。')),
        el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label mono' }, '--motion-primary'), primaryInput),
      )
    } else {
      const copyBtn = el('button', { type: 'button', className: 'btn btn-sm btn-secondary' }, svgIcon('copy', 12), t('复制 HTML'))
      copyBtn.onclick = () => {
        void navigator.clipboard?.writeText(card.html).catch(() => undefined)
      }
      const validateBtn = el('button', { type: 'button', className: 'btn btn-sm btn-secondary' }, svgIcon('check', 12), t('安全红线校验'))
      validateBtn.onclick = () => {
        void this.callbacks.onValidateMotionHtml(card.html)
      }
      panel.append(
        el('div', { className: 'vs-actions' }, copyBtn, validateBtn),
        el('pre', { className: 'vs-pre vs-code-preview' }, card.html.slice(0, 4000)),
      )
    }

    return el('div', { className: 'vs-insp-content' }, tablist, panel)
  }

  private renderSeamInspector(seam: StudioSeamSpec): HTMLElement {
    const compiledSeam = this.compiled?.seams.find(s => s.seamId === seam.seamId)
    const timeUs = compiledSeam?.outputTimeUs ?? 0
    const tc = formatTimecodeUs(timeUs)

    const grid = el('div', { className: 'vs-pill-grid' })
    const prevSeamOption = SEAM_TRANSITION_OPTIONS.find(opt => opt.id === seam.kind)
    for (const tr of SEAM_TRANSITION_OPTIONS) {
      const active = seam.kind === tr.id
      const btn = el('button', { type: 'button', className: `vs-choice-pill${active ? ' is-active' : ''}` }, t(tr.name))
      btn.onclick = () => {
        this.callbacks.onCommitDirectEdit({
          pathKey: `seam.${seam.seamId}.kind`,
          targetLabel: t('接缝转场'),
          timecodeLabel: tc,
          fromValue: seam.kind,
          toValue: tr.id,
          fromLabel: prevSeamOption ? t(prevSeamOption.name) : seam.kind,
          toLabel: t(tr.name),
        })
      }
      grid.append(btn)
    }

    const listenBtn = el('button', { type: 'button', className: 'btn btn-sm btn-primary' }, svgIcon('headphones', 12), t('试听前后 1.5s'))
    listenBtn.onclick = () => this.callbacks.onAuditionSeam(timeUs)

    return el(
      'div',
      { className: 'vs-insp-body' },
      el('div', { className: 'vs-insp-section-title' }, t('切口转场 ({{timecode}})', { timecode: tc })),
      grid,
      this.renderSliderRow({
        label: t('句前保护区'),
        min: 0,
        max: 300,
        step: 10,
        value: Math.round(seam.preGuardUs / 1000),
        unit: ' ms',
        onLive: () => undefined,
        onCommit: (fromVal, toVal) =>
          this.callbacks.onCommitDirectEdit({
            pathKey: `seam.${seam.seamId}.preGuardUs`,
            targetLabel: t('句前保护区'),
            timecodeLabel: tc,
            fromValue: fromVal * 1000,
            toValue: toVal * 1000,
            fromLabel: `${fromVal}ms`,
            toLabel: `${toVal}ms`,
          }),
      }),
      this.renderSliderRow({
        label: t('句后保护区'),
        min: 0,
        max: 300,
        step: 10,
        value: Math.round(seam.postGuardUs / 1000),
        unit: ' ms',
        onLive: () => undefined,
        onCommit: (fromVal, toVal) =>
          this.callbacks.onCommitDirectEdit({
            pathKey: `seam.${seam.seamId}.postGuardUs`,
            targetLabel: t('句后保护区'),
            timecodeLabel: tc,
            fromValue: fromVal * 1000,
            toValue: toVal * 1000,
            fromLabel: `${fromVal}ms`,
            toLabel: `${toVal}ms`,
          }),
      }),
      listenBtn,
    )
  }

  render(): void {
    this.root.setAttribute('aria-label', t('属性检查器'))
    const closeBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('关闭属性检查器') }, svgIcon('close', 13)),
      t('关闭属性检查器'),
    )
    closeBtn.onclick = () => this.callbacks.onClose()

    let heading = t('属性检查器')
    let body: HTMLElement = el('p', { className: 'vs-empty vs-insp-empty' }, t('点击时间轴片段、动效卡、字幕或接缝即可滑出对应的 0ms 直改控件。'))
    let aiPromptHint = t('请优化当前选中片段的画面节奏与视觉效果')

    const sel = this.selection
    if (sel?.kind === 'clip') {
      const clip = this.intent?.clips.find(c => c.clipId === sel.clipId)
      if (clip) {
        heading = t('视频片段 · {{id}}', { id: clip.clipId.slice(0, 10) })
        body = this.renderClipInspector(clip)
        aiPromptHint = t('请调整片段 {{clipId}} 的运镜与调色节奏', { clipId: clip.clipId })
      }
    } else if (sel?.kind === 'subtitle') {
      heading = t('字幕花字与声纹')
      body = this.renderSubtitleInspector()
      aiPromptHint = t('请调整当前字幕花字风格与断句节奏')
    } else if (sel?.kind === 'motionCard') {
      const card = this.cards.find(c => c.cardId === sel.cardId)
      if (card) {
        heading = t('动效卡 · {{title}}', { title: t(card.schema.title) })
        body = this.renderMotionCardInspector(card)
        aiPromptHint = t('请基于 {{path}} 重绘此动效卡样式，保留当前已修改参数：{{params}}', {
          path: card.htmlPath,
          params: JSON.stringify(card.params),
        })
      }
    } else if (sel?.kind === 'seam') {
      const seam = this.intent?.seams.find(s => s.seamId === sel.seamId)
      if (seam) {
        const seamOpt = SEAM_TRANSITION_OPTIONS.find(opt => opt.id === seam.kind)
        heading = t('切口接缝 · {{kind}}', { kind: seamOpt ? t(seamOpt.name) : seam.kind })
        body = this.renderSeamInspector(seam)
        aiPromptHint = t('请优化接缝 {{seamId}} 的过渡与呼吸感', { seamId: seam.seamId })
      }
    }

    const askAiBtn = el(
      'button',
      { type: 'button', className: 'btn btn-secondary vs-insp-ai-btn' },
      svgIcon('sparkles', 13),
      t('让 AI 调整此片段…'),
    )
    askAiBtn.onclick = () => this.callbacks.onAskAiForSelection(aiPromptHint)

    this.root.replaceChildren(
      el('div', { className: 'vs-insp-head' }, el('span', { className: 'vs-insp-title' }, heading), closeBtn),
      el('div', { className: 'vs-insp-scroll' }, body),
      el('div', { className: 'vs-insp-foot' }, askAiBtn),
    )
  }
}
