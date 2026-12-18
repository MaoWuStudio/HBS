// SPDX-License-Identifier: MPL-2.0
import { bindTooltip, el, formatDurationShortUs, formatTimecodeUs, svgIcon } from '../dom.ts'
import { t } from '../i18n.ts'
import { computeTimelineRulerTicks, snapTimeUs, type SnapTarget } from '../state.ts'
import type {
  StudioCompiledSeam,
  StudioCompiledTimeline,
  StudioEditIntent,
  StudioMediaAsset,
  StudioMediaFactIndex,
  StudioMotionCard,
  StudioSelection,
  StudioToolMode,
} from '../types'
import type { ContextMenuOpenRequest } from './contextMenu.ts'

export interface TimelineViewCallbacks {
  readonly onSeekUs: (timeUs: number) => void
  readonly onSelect: (selection: StudioSelection) => void
  readonly onAuditionSeam: (seamTimeUs: number) => void
  readonly onSplitClipAtUs: (clipId: string, splitUs: number) => void
  readonly onRequestAiTailExtend: (input: {
    readonly clipId: string
    readonly assetId: string
    readonly tailPtsUs: number
    readonly extendSec: number
  }) => void
  readonly onAddChapterAtUs: (timeUs: number) => void
  readonly onAddTimelineCapsule: (timeUs: number, comment: string, shotId?: string) => void
  readonly onOpenContextMenu: (req: ContextMenuOpenRequest) => void
  readonly onToggleExpanded?: (expanded: boolean) => void
}

export class TimelineView {
  readonly root: HTMLElement
  private readonly callbacks: TimelineViewCallbacks

  private intent: StudioEditIntent | null = null
  private compiled: StudioCompiledTimeline | null = null
  private assets: readonly StudioMediaAsset[] = []
  private facts: readonly StudioMediaFactIndex[] = []
  private cards: readonly StudioMotionCard[] = []
  private selection: StudioSelection = null
  private toolMode: StudioToolMode = 'select'
  private expanded = false
  private pixelsPerSecond = 28
  private playheadUs = 0
  private scrollLeftPx = 0

  private scrollWrapEl: HTMLDivElement | null = null
  private playheadLineEl: HTMLDivElement | null = null

  constructor(callbacks: TimelineViewCallbacks) {
    this.callbacks = callbacks
    this.root = el('section', { className: 'vs-timeline-shell', 'data-expanded': 'false' })
    this.render()
  }

  setState(opts: {
    intent?: StudioEditIntent | null
    compiled?: StudioCompiledTimeline | null
    assets?: readonly StudioMediaAsset[]
    facts?: readonly StudioMediaFactIndex[]
    cards?: readonly StudioMotionCard[]
    selection?: StudioSelection
    toolMode?: StudioToolMode
    playheadUs?: number
    expanded?: boolean
  }): void {
    if (opts.intent !== undefined) this.intent = opts.intent
    if (opts.compiled !== undefined) this.compiled = opts.compiled
    if (opts.assets !== undefined) this.assets = opts.assets
    if (opts.facts !== undefined) this.facts = opts.facts
    if (opts.cards !== undefined) this.cards = opts.cards
    if (opts.selection !== undefined) this.selection = opts.selection
    if (opts.toolMode !== undefined) this.toolMode = opts.toolMode
    if (opts.playheadUs !== undefined) this.playheadUs = opts.playheadUs
    if (opts.expanded !== undefined) {
      this.expanded = opts.expanded
      this.root.dataset.expanded = opts.expanded ? 'true' : 'false'
    }
    this.render()
  }

  updatePlayhead(timeUs: number): void {
    this.playheadUs = timeUs
    if (this.playheadLineEl) {
      const x = Math.round((timeUs / 1_000_000) * this.pixelsPerSecond)
      this.playheadLineEl.style.transform = `translateX(${x}px)`
    }
  }

  toggleExpanded(): void {
    this.expanded = !this.expanded
    this.root.dataset.expanded = this.expanded ? 'true' : 'false'
    this.callbacks.onToggleExpanded?.(this.expanded)
    this.render()
  }

  private collectSnapTargets(): SnapTarget[] {
    const targets: SnapTarget[] = [{ timeUs: this.playheadUs, kind: 'playhead' }]
    for (const seam of this.compiled?.seams ?? []) {
      targets.push({ timeUs: seam.outputTimeUs, kind: 'seam' })
    }
    for (const cue of this.compiled?.subtitles ?? []) {
      for (const word of cue.words) {
        targets.push({ timeUs: word.outputStartUs, kind: 'word' })
      }
    }
    for (const ch of this.intent?.chapters ?? []) {
      targets.push({ timeUs: ch.startUs, kind: 'chapter' })
    }
    for (const fact of this.facts) {
      for (const beat of fact.signals.beatGridUs) {
        targets.push({ timeUs: beat, kind: 'beat' })
      }
    }
    return targets
  }

  private peaksForAsset(assetId: string): readonly number[] {
    const fact = this.facts.find(f => f.assetId === assetId)
    return fact?.signals.channelPeaks[0] ?? []
  }

  private renderWaveformBars(assetId: string, widthPx: number): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('class', 'vs-wave-svg')
    svg.setAttribute('viewBox', `0 0 ${Math.max(20, widthPx)} 28`)
    svg.setAttribute('preserveAspectRatio', 'none')
    svg.setAttribute('aria-hidden', 'true')

    const peaks = this.peaksForAsset(assetId)
    const barCount = Math.max(8, Math.min(240, Math.floor(widthPx / 3)))
    const step = widthPx / barCount
    const dParts: string[] = []
    for (let i = 0; i < barCount; i++) {
      let amp = 0.2
      if (peaks.length > 0) {
        const pIdx = Math.min(peaks.length - 1, Math.floor((i / barCount) * peaks.length))
        amp = Math.max(0.08, Math.min(1, Math.abs(peaks[pIdx] ?? 0.2)))
      } else {
        // Deterministic subtle placeholder waveform when asset has no audio peaks yet
        amp = 0.14 + 0.12 * Math.abs(Math.sin(i * 0.7))
      }
      const h = Math.max(2, amp * 22)
      const x = (i * step + step * 0.5).toFixed(1)
      const y1 = (14 - h / 2).toFixed(1)
      const y2 = (14 + h / 2).toFixed(1)
      dParts.push(`M${x} ${y1}V${y2}`)
    }
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', dParts.join(' '))
    svg.append(path)
    return svg
  }

  private renderDuckingCurve(totalDurationUs: number, totalWidthPx: number): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('class', 'vs-duck-svg')
    svg.setAttribute('viewBox', `0 0 ${Math.max(40, totalWidthPx)} 24`)
    svg.setAttribute('preserveAspectRatio', 'none')
    svg.setAttribute('aria-hidden', 'true')

    const audioSegs = this.compiled?.audioSegments ?? []
    const keyframes = audioSegs.flatMap(s => s.duckingKeyframes ?? [])
    const points: string[] = []
    if (keyframes.length >= 2) {
      for (const kf of keyframes) {
        const x = (kf.outputTimeUs / Math.max(1, totalDurationUs)) * totalWidthPx
        const y = kf.gainDb < -6 ? 19 : 6
        points.push(`${x.toFixed(1)},${y}`)
      }
    } else {
      // Derive visual ducking envelope from subtitle speech windows
      points.push('0,6')
      for (const cue of this.compiled?.subtitles ?? []) {
        const x1 = (cue.outputStartUs / Math.max(1, totalDurationUs)) * totalWidthPx
        const x2 = (cue.outputEndUs / Math.max(1, totalDurationUs)) * totalWidthPx
        points.push(`${Math.max(0, x1 - 4).toFixed(1)},6`, `${x1.toFixed(1)},19`, `${x2.toFixed(1)},19`, `${Math.min(totalWidthPx, x2 + 4).toFixed(1)},6`)
      }
      points.push(`${totalWidthPx.toFixed(1)},6`)
    }
    const poly = document.createElementNS(ns, 'polyline')
    poly.setAttribute('points', points.join(' '))
    svg.append(poly)
    return svg
  }

  private renderSeamHandle(seam: StudioCompiledSeam): HTMLElement {
    const xPx = Math.round((seam.outputTimeUs / 1_000_000) * this.pixelsPerSecond)
    const isSelected = this.selection?.kind === 'seam' && this.selection.seamId === seam.seamId
    const hasTightWarn = Boolean(
      this.compiled?.warnings.some(w => w.code === 'tight_speech_guard' && w.seamId === seam.seamId),
    )

    const auditionBtn = bindTooltip(
      el('button', { type: 'button', className: 'vs-seam-audition', 'aria-label': t('试听切口前后 1.5 秒') }, svgIcon('headphones', 11)),
      t('试听接缝前后 1.5s ({{timecode}})', { timecode: formatTimecodeUs(seam.outputTimeUs) }),
    )
    auditionBtn.onclick = event => {
      event.stopPropagation()
      this.callbacks.onAuditionSeam(seam.outputTimeUs)
    }

    const seamZone = el(
      'div',
      {
        className: `vs-seam-zone${isSelected ? ' is-selected' : ''}${hasTightWarn ? ' is-warn' : ''}`,
        'data-seam-id': seam.seamId,
      },
      el('span', { className: 'vs-seam-line' }),
      auditionBtn,
    )
    seamZone.style.left = `${xPx}px`
    seamZone.onclick = event => {
      event.stopPropagation()
      this.callbacks.onSelect({ kind: 'seam', seamId: seam.seamId })
    }
    seamZone.oncontextmenu = event => {
      event.preventDefault()
      event.stopPropagation()
      this.callbacks.onOpenContextMenu({
        domain: 'seam',
        clientX: event.clientX,
        clientY: event.clientY,
        heading: t('接缝 · {{timecode}} ({{kind}})', { timecode: formatTimecodeUs(seam.outputTimeUs), kind: seam.kind }),
        items: [
          { id: 'seam-listen', label: t('试听前后 1.5 秒'), shortcut: 'Shift+Space', onSelect: () => this.callbacks.onAuditionSeam(seam.outputTimeUs) },
          { id: 'seam-inspect', label: t('编辑转场与语音保护区'), onSelect: () => this.callbacks.onSelect({ kind: 'seam', seamId: seam.seamId }) },
          {
            id: 'seam-ai-bridge',
            label: t('AI 首尾帧魔法桥接此切口…'),
            kind: 'ai',
            dividerBefore: true,
            onSelect: () =>
              this.callbacks.onAddTimelineCapsule(
                seam.outputTimeUs,
                t('请为 {{timecode}} 处切口生成 AI 首尾帧过渡桥接', { timecode: formatTimecodeUs(seam.outputTimeUs) }),
              ),
          },
        ],
      })
    }
    return seamZone
  }

  private renderZoomFooter(totalDurationUs: number, totalWidthPx: number): HTMLElement {
    const zoomOutBtn = bindTooltip(
      el('button', { type: 'button', className: 'vs-zoom-btn', 'aria-label': t('缩小时间轴') }, svgIcon('minus', 10)),
      t('缩小时间轴'),
    )
    zoomOutBtn.onclick = () => {
      this.pixelsPerSecond = Math.max(6, Math.round(this.pixelsPerSecond * 0.75))
      this.render()
    }

    const fitBtn = bindTooltip(
      el('button', { type: 'button', className: 'vs-zoom-btn mono' }, t('适配')),
      t('缩放到整条时间线适配视口'),
    )
    fitBtn.onclick = () => {
      const vw = Math.max(360, this.root.clientWidth - 96)
      const sec = Math.max(4, totalDurationUs / 1_000_000)
      this.pixelsPerSecond = Math.max(6, Math.min(120, Math.floor(vw / sec)))
      this.render()
    }

    const zoomInBtn = bindTooltip(
      el('button', { type: 'button', className: 'vs-zoom-btn', 'aria-label': t('放大时间轴') }, svgIcon('plus', 10)),
      t('放大时间轴'),
    )
    zoomInBtn.onclick = () => {
      this.pixelsPerSecond = Math.min(180, Math.round(this.pixelsPerSecond * 1.35))
      this.render()
    }

    const thumb = el('span', { className: 'vs-zoom-thumb' })
    const ratio = Math.min(1, Math.max(0.12, (this.root.clientWidth || 640) / Math.max(1, totalWidthPx)))
    thumb.style.width = `${Math.round(ratio * 100)}%`
    thumb.style.left = `${Math.round((this.scrollLeftPx / Math.max(1, totalWidthPx)) * 100)}%`

    return el(
      'div',
      { className: 'vs-timeline-zoombar' },
      el('div', { className: 'vs-zoom-track' }, thumb),
      el('div', { className: 'vs-zoom-controls' }, zoomOutBtn, fitBtn, zoomInBtn),
    )
  }

  render(): void {
    const totalDurationUs = Math.max(10_000_000, this.compiled?.totalDurationUs ?? 0)
    const viewportWidth = Math.max(480, this.root.clientWidth || 720)
    const totalWidthPx = Math.max(viewportWidth - 20, Math.ceil((totalDurationUs / 1_000_000) * this.pixelsPerSecond) + 120)

    const chapters = this.intent?.chapters ?? []
    const chapterXs = chapters.map(ch => Math.round((ch.startUs / 1_000_000) * this.pixelsPerSecond))
    const ticks = computeTimelineRulerTicks({
      totalDurationUs,
      pixelsPerSecond: this.pixelsPerSecond,
      viewportWidthPx: viewportWidth,
      chapterXPositions: chapterXs,
      rightReservedPx: 108,
    })

    // Ruler strip
    const ruler = el('div', { className: 'vs-ruler' })
    ruler.style.width = `${totalWidthPx}px`
    for (const tick of ticks) {
      const tEl = el('span', { className: `vs-tick${tick.major ? ' is-major' : ''}` })
      tEl.style.left = `${tick.xPx}px`
      if (tick.label) {
        tEl.append(el('span', { className: 'vs-tick-label mono' }, tick.label))
      }
      ruler.append(tEl)
    }
    for (const ch of chapters) {
      const flag = bindTooltip(
        el('span', { className: 'vs-chapter-flag' }, ch.title),
        t('章节：{{title}} ({{timecode}})', { title: ch.title, timecode: formatTimecodeUs(ch.startUs, false) }),
      )
      flag.style.left = `${Math.round((ch.startUs / 1_000_000) * this.pixelsPerSecond)}px`
      ruler.append(flag)
    }

    const seekFromPointer = (clientX: number, snap: boolean) => {
      const rect = ruler.getBoundingClientRect()
      const x = Math.max(0, clientX - rect.left)
      const rawUs = Math.round((x / this.pixelsPerSecond) * 1_000_000)
      if (!snap) {
        this.callbacks.onSeekUs(rawUs)
        return
      }
      const thresholdUs = Math.round((8 / this.pixelsPerSecond) * 1_000_000)
      const { timeUs } = snapTimeUs(rawUs, this.collectSnapTargets(), thresholdUs)
      this.callbacks.onSeekUs(timeUs)
    }

    ruler.onpointerdown = event => {
      if (event.button !== 0) return
      event.preventDefault()
      seekFromPointer(event.clientX, true)
      const onMove = (e: PointerEvent) => seekFromPointer(e.clientX, !e.altKey)
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    }
    ruler.oncontextmenu = event => {
      event.preventDefault()
      const rect = ruler.getBoundingClientRect()
      const rawUs = Math.round((Math.max(0, event.clientX - rect.left) / this.pixelsPerSecond) * 1_000_000)
      this.callbacks.onOpenContextMenu({
        domain: 'ruler',
        clientX: event.clientX,
        clientY: event.clientY,
        heading: t('标尺 · {{timecode}}', { timecode: formatTimecodeUs(rawUs) }),
        items: [
          { id: 'ruler-seek', label: t('跳到此时间点'), onSelect: () => this.callbacks.onSeekUs(rawUs) },
          { id: 'ruler-chapter', label: t('在此处添加章节标记'), shortcut: 'M', onSelect: () => this.callbacks.onAddChapterAtUs(rawUs) },
          { id: 'ruler-toggle', label: this.expanded ? t('收起为磁吸主轨') : t('展开 4 层精简微调轨'), shortcut: 'T', onSelect: () => this.toggleExpanded() },
        ],
      })
    }

    // Track lane builder
    const tracksWrap = el('div', { className: 'vs-tracks-canvas' })
    tracksWrap.style.width = `${totalWidthPx}px`

    // Layer 1 (Expanded only): Subtitles track
    if (this.expanded) {
      const subLane = el('div', { className: 'vs-track-lane vs-lane-sub' })
      for (const cue of this.compiled?.subtitles ?? []) {
        const leftPx = Math.round((cue.outputStartUs / 1_000_000) * this.pixelsPerSecond)
        const wPx = Math.max(24, Math.round(((cue.outputEndUs - cue.outputStartUs) / 1_000_000) * this.pixelsPerSecond))
        const selected = this.selection?.kind === 'subtitle' && this.selection.cueId === cue.cueId
        const chip = el('button', { type: 'button', className: `vs-sub-clip${selected ? ' is-selected' : ''}` }, cue.text)
        chip.style.left = `${leftPx}px`
        chip.style.width = `${wPx}px`
        chip.onclick = event => {
          event.stopPropagation()
          this.callbacks.onSelect({ kind: 'subtitle', cueId: cue.cueId })
          this.callbacks.onSeekUs(cue.outputStartUs)
        }
        subLane.append(chip)
      }
      tracksWrap.append(subLane)

      // Layer 2 (Expanded only): Overlays & HTML Motion cards with word_id vertical anchor lines
      const ovLane = el('div', { className: 'vs-track-lane vs-lane-overlay' })
      for (const ov of this.compiled?.overlays ?? []) {
        const leftPx = Math.round((ov.outputStartUs / 1_000_000) * this.pixelsPerSecond)
        const wPx = Math.max(36, Math.round(((ov.outputEndUs - ov.outputStartUs) / 1_000_000) * this.pixelsPerSecond))
        const card = ov.motionCardId ? this.cards.find(c => c.cardId === ov.motionCardId) : null
        const selected = Boolean(
          this.selection?.kind === 'motionCard'
          && (this.selection.cardId === ov.motionCardId || this.selection.overlayId === ov.overlayId),
        )
        const label = card
          ? t('动效 · {{title}}', { title: card.schema.title })
          : ov.kind === 'quote_highlight'
            ? t('报道划线卡')
            : `B-Roll · #${ov.anchorStartWordId}`
        const chip = el(
          'button',
          { type: 'button', className: `vs-ov-clip${selected ? ' is-selected' : ''}` },
          el('span', { className: 'vs-ov-anchor-line', 'aria-hidden': 'true' }),
          el('span', { className: 'vs-ov-label' }, label),
        )
        chip.style.left = `${leftPx}px`
        chip.style.width = `${wPx}px`
        chip.onclick = event => {
          event.stopPropagation()
          if (ov.motionCardId) {
            this.callbacks.onSelect({ kind: 'motionCard', cardId: ov.motionCardId, overlayId: ov.overlayId })
          }
          this.callbacks.onSeekUs(ov.outputStartUs)
        }
        ovLane.append(chip)
      }
      tracksWrap.append(ovLane)
    }

    // Layer 3 (Always visible): Primary magnetic spine track with real waveforms, seam audition & AI tail extend
    const spineLane = el('div', { className: 'vs-track-lane vs-lane-spine' })
    const primarySegs = (this.compiled?.videoSegments ?? []).filter(seg => seg.trackIndex === 0)
    for (const seg of primarySegs) {
      const leftPx = Math.round((seg.outputStartUs / 1_000_000) * this.pixelsPerSecond)
      const wPx = Math.max(34, Math.round(((seg.outputEndUs - seg.outputStartUs) / 1_000_000) * this.pixelsPerSecond))
      const selected = this.selection?.kind === 'clip' && this.selection.clipId === seg.clipId
      const asset = this.assets.find(a => a.assetId === seg.assetId)
      const durLabel = formatDurationShortUs(seg.outputEndUs - seg.outputStartUs)

      // Right-edge AI tail-extend handle
      const extendGhost = el('span', { className: 'vs-extend-ghost mono', hidden: true })
      const extendHandle = bindTooltip(
        el('span', { className: 'vs-clip-tail-handle', role: 'separator', 'aria-label': t('拖超原片长度触发 AI 尾帧延展') }),
        t('向右拖超原片时长触发 AI 延展补帧（自动抽精准尾帧）'),
      )
      extendHandle.onpointerdown = event => {
        event.preventDefault()
        event.stopPropagation()
        const startX = event.clientX
        let extraSec = 0
        extendHandle.setPointerCapture(event.pointerId)
        const onMove = (moveEvt: PointerEvent) => {
          const dx = Math.max(0, moveEvt.clientX - startX)
          if (dx > 8) {
            extraSec = Math.round((dx / this.pixelsPerSecond) * 10) / 10
            extendGhost.hidden = false
            extendGhost.style.width = `${dx}px`
            extendGhost.textContent = t('AI 延展补帧 +{{seconds}}s', { seconds: extraSec.toFixed(1) })
          } else {
            extraSec = 0
            extendGhost.hidden = true
          }
        }
        const onUp = () => {
          extendGhost.hidden = true
          extendHandle.removeEventListener('pointermove', onMove)
          extendHandle.removeEventListener('pointerup', onUp)
          extendHandle.removeEventListener('pointercancel', onUp)
          if (extraSec >= 0.3) {
            this.callbacks.onRequestAiTailExtend({
              clipId: seg.clipId,
              assetId: seg.assetId,
              tailPtsUs: Math.min(asset?.durationUs ?? seg.sourceEndUs, seg.sourceEndUs),
              extendSec: extraSec,
            })
          }
        }
        extendHandle.addEventListener('pointermove', onMove)
        extendHandle.addEventListener('pointerup', onUp)
        extendHandle.addEventListener('pointercancel', onUp)
      }

      const clipEl = el(
        'div',
        { className: `vs-spine-clip${selected ? ' is-selected' : ''}`, 'data-clip-id': seg.clipId },
        el(
          'div',
          { className: 'vs-clip-head' },
          el('span', { className: 'vs-clip-name' }, asset ? asset.assetId.slice(0, 14) : seg.clipId),
          el('span', { className: 'mono muted' }, durLabel),
        ),
        this.renderWaveformBars(seg.assetId, wPx),
        extendHandle,
        extendGhost,
      )
      clipEl.style.left = `${leftPx}px`
      clipEl.style.width = `${wPx}px`
      clipEl.onclick = event => {
        event.stopPropagation()
        if (this.toolMode === 'cut') {
          const rect = clipEl.getBoundingClientRect()
          const relRatio = Math.max(0.05, Math.min(0.95, (event.clientX - rect.left) / Math.max(1, rect.width)))
          const splitUs = Math.round(seg.outputStartUs + (seg.outputEndUs - seg.outputStartUs) * relRatio)
          this.callbacks.onSplitClipAtUs(seg.clipId, splitUs)
          return
        }
        this.callbacks.onSelect({ kind: 'clip', clipId: seg.clipId })
      }
      clipEl.oncontextmenu = event => {
        event.preventDefault()
        event.stopPropagation()
        this.callbacks.onOpenContextMenu({
          domain: 'clip',
          clientX: event.clientX,
          clientY: event.clientY,
          heading: t('主轨片段 · {{duration}}', { duration: durLabel }),
          items: [
            { id: 'clip-inspect', label: t('在检查器调节画面、调色与声音'), onSelect: () => this.callbacks.onSelect({ kind: 'clip', clipId: seg.clipId }) },
            {
              id: 'clip-split',
              label: t('在当前播放头切开片段'),
              shortcut: 'C',
              onSelect: () => this.callbacks.onSplitClipAtUs(seg.clipId, Math.max(seg.outputStartUs + 200_000, Math.min(seg.outputEndUs - 200_000, this.playheadUs))),
            },
            {
              id: 'clip-extend',
              label: t('抽取尾帧并攒 AI 延展补帧 +2.0s'),
              kind: 'ai',
              dividerBefore: true,
              onSelect: () =>
                this.callbacks.onRequestAiTailExtend({
                  clipId: seg.clipId,
                  assetId: seg.assetId,
                  tailPtsUs: seg.sourceEndUs,
                  extendSec: 2,
                }),
            },
          ],
        })
      }
      spineLane.append(clipEl)
    }

    for (const seam of this.compiled?.seams ?? []) {
      spineLane.append(this.renderSeamHandle(seam))
    }

    if (primarySegs.length === 0) {
      spineLane.append(el('div', { className: 'vs-lane-empty muted' }, t('主叙事轨为空 — 拖入本地视频或在素材箱双击入轨')))
    }
    tracksWrap.append(spineLane)

    // Layer 4 (Expanded only): BGM & -12dB ducking envelope lane
    if (this.expanded) {
      const bgmLane = el('div', { className: 'vs-track-lane vs-lane-bgm' })
      const bgms = this.intent?.bgmTracks ?? []
      if (bgms.length > 0) {
        for (const bgm of bgms) {
          const leftPx = Math.round((bgm.startUs / 1_000_000) * this.pixelsPerSecond)
          const wPx = Math.max(60, Math.round(((bgm.endUs - bgm.startUs) / 1_000_000) * this.pixelsPerSecond))
          const bar = el(
            'div',
            { className: 'vs-bgm-clip' },
            el('span', { className: 'vs-bgm-label mono' }, t('BGM · 人声自动闪避 -12 dB')),
            this.renderDuckingCurve(bgm.endUs - bgm.startUs, wPx),
          )
          bar.style.left = `${leftPx}px`
          bar.style.width = `${wPx}px`
          bgmLane.append(bar)
        }
      } else {
        bgmLane.append(
          el('div', { className: 'vs-bgm-placeholder mono muted' }, t('BGM 闪避轨（挂载配乐后自动绘制 -12 dB 语音闪避包络）')),
        )
      }
      tracksWrap.append(bgmLane)
    }

    // Playhead indicator
    const playheadLine = el('div', { className: 'vs-playhead-line' }, el('span', { className: 'vs-playhead-cap' }))
    playheadLine.style.transform = `translateX(${Math.round((this.playheadUs / 1_000_000) * this.pixelsPerSecond)}px)`
    this.playheadLineEl = playheadLine

    const scrollWrap = el('div', { className: 'vs-timeline-scroll' }, ruler, tracksWrap, playheadLine)
    scrollWrap.scrollLeft = this.scrollLeftPx
    scrollWrap.onscroll = () => {
      this.scrollLeftPx = scrollWrap.scrollLeft
    }
    this.scrollWrapEl = scrollWrap

    const expandToggleBtn = bindTooltip(
      el(
        'button',
        { type: 'button', className: 'btn btn-sm btn-secondary vs-timeline-expand-btn' },
        svgIcon(this.expanded ? 'collapse' : 'expand', 11),
        this.expanded ? t('收起主轨') : t('4 层微调'),
      ),
      t('切换磁吸主轨 (96px) 与 4 层精简微调轨 (T)'),
    )
    expandToggleBtn.onclick = () => this.toggleExpanded()

    const laneLabels = this.expanded
      ? el(
          'div',
          { className: 'vs-lane-labels' },
          el('div', { className: 'vs-lane-label-ruler' }),
          el('div', { className: 'vs-lane-label' }, t('字幕')),
          el('div', { className: 'vs-lane-label' }, t('覆叠')),
          el('div', { className: 'vs-lane-label' }, t('主轨')),
          el('div', { className: 'vs-lane-label' }, 'BGM'),
        )
      : null

    this.root.replaceChildren(
      el('div', { className: 'vs-timeline-body' }, laneLabels, scrollWrap, expandToggleBtn),
      this.renderZoomFooter(totalDurationUs, totalWidthPx),
    )
  }

  getScrollLeft(): number {
    return this.scrollWrapEl?.scrollLeft ?? this.scrollLeftPx
  }
}
