// SPDX-License-Identifier: MPL-2.0
import { bindTooltip, circledNumber, el, formatTimecodeUs, gridName, svgIcon } from '../dom.ts'
import { subscribeVideoStudioLocale, t } from '../i18n.ts'
import { ALLOWED_PLAYBACK_RATES, type PlaybackRate, type PreviewQualityMode, type TimelinePlayer } from '../playback/index.ts'
import type {
  StudioAspectPreset,
  StudioIntentCapsule,
  StudioNormRect,
  StudioToolMode,
} from '../types'
import type { ContextMenuOpenRequest } from './contextMenu.ts'

export interface MonitorViewCallbacks {
  readonly onPlayPause: () => void
  readonly onStepFrame: (delta: number) => void
  readonly onSeekUs: (timeUs: number) => void
  readonly onRateChange: (rate: PlaybackRate) => void
  readonly onToggleMute: () => void
  readonly onPreviewModeChange: (mode: PreviewQualityMode) => void
  readonly onDualSplitDrag: (ratio: number) => void
  readonly onDualSplitCommit: (fromRatio: number, toRatio: number) => void
  readonly onAddSpatialCapsule: (input: { readonly timeUs: number; readonly normRect: StudioNormRect; readonly comment: string }) => void
  readonly onSelectCapsule: (capsule: StudioIntentCapsule) => void
  readonly onDeleteCapsule: (capsuleId: string) => void
  readonly onCaptureFrame: () => void
  readonly onOpenContextMenu: (req: ContextMenuOpenRequest) => void
  readonly onOpenInspectorForActive: () => void
}

export class MonitorView {
  readonly root: HTMLElement
  private readonly player: TimelinePlayer
  private readonly callbacks: MonitorViewCallbacks

  private readonly stageBox: HTMLDivElement
  private readonly viewportHost: HTMLDivElement
  private readonly overlayHost: HTMLDivElement
  private readonly transportBar: HTMLDivElement
  private readonly timeReadout: HTMLSpanElement
  private readonly playBtn: HTMLButtonElement
  private readonly stepBackBtn: HTMLButtonElement
  private readonly stepFwdBtn: HTMLButtonElement
  private readonly muteBtn: HTMLButtonElement
  private readonly rateSelect: HTMLSelectElement
  private readonly qualityBtn: HTMLButtonElement
  private readonly captureBtn: HTMLButtonElement
  private readonly reviewBtn: HTMLButtonElement
  private readonly fsBtn: HTMLButtonElement
  private readonly reviewBackdrop: HTMLDivElement
  private readonly reviewStageHost: HTMLDivElement
  private readonly reviewTitleEl: HTMLSpanElement
  private readonly reviewPlayBtn: HTMLButtonElement
  private readonly exitReviewBtn: HTMLButtonElement
  private readonly unsubscribeLocale: () => void

  private aspect: StudioAspectPreset = '16:9'
  private dualSplitRatio = 0.35
  private toolMode: StudioToolMode = 'select'
  private isPlaying = false
  private muted = false
  private playbackRate: PlaybackRate = 1
  private previewMode: PreviewQualityMode = 'proxy'
  private playheadUs = 0
  private durationUs = 0
  private capsules: readonly StudioIntentCapsule[] = []
  private hasMedia = false
  private reviewOpen = false
  private pendingPin: { readonly x: number; readonly y: number } | null = null

  constructor(player: TimelinePlayer, callbacks: MonitorViewCallbacks) {
    this.player = player
    this.callbacks = callbacks

    this.viewportHost = el('div', { className: 'vs-monitor-canvas-host' })
    this.overlayHost = el('div', { className: 'vs-monitor-overlays' })
    this.stageBox = el('div', { className: 'vs-monitor-frame', 'data-aspect': this.aspect }, this.viewportHost, this.overlayHost)

    this.playBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon vs-play-btn', 'aria-label': t('播放或暂停') }, svgIcon('play', 14)),
      t('播放 / 暂停 (Space)'),
    )
    this.playBtn.onclick = () => this.callbacks.onPlayPause()

    this.stepBackBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('上一帧') }, svgIcon('stepBack', 13)),
      t('上一帧 (Left)'),
    )
    this.stepBackBtn.onclick = () => this.callbacks.onStepFrame(-1)

    this.stepFwdBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('下一帧') }, svgIcon('stepFwd', 13)),
      t('下一帧 (Right)'),
    )
    this.stepFwdBtn.onclick = () => this.callbacks.onStepFrame(1)

    this.timeReadout = el('span', { className: 'vs-timecode mono' }, '00:00.0 / 00:00.0')

    this.rateSelect = el(
      'select',
      { className: 'vs-mini-select mono', 'aria-label': t('播放倍速') },
      ...ALLOWED_PLAYBACK_RATES.map(r => el('option', { value: String(r), selected: r === 1 }, `${r}x`)),
    )
    this.rateSelect.onchange = () => {
      this.playbackRate = Number(this.rateSelect.value) as PlaybackRate
      this.callbacks.onRateChange(this.playbackRate)
    }

    this.muteBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('静音切换') }, svgIcon('volume', 13)),
      t('静音 / 取消静音'),
    )
    this.muteBtn.onclick = () => this.callbacks.onToggleMute()

    this.qualityBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-sm btn-ghost mono' }, t('480p 代理')),
      t('切换代理流与原片流（保持当前播放头）'),
    )
    this.qualityBtn.onclick = () => {
      const next: PreviewQualityMode = this.previewMode === 'proxy' ? 'original' : 'proxy'
      this.previewMode = next
      this.qualityBtn.textContent = next === 'proxy' ? t('480p 代理') : t('原片流')
      this.callbacks.onPreviewModeChange(next)
    }

    this.captureBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('抓取当前预览帧 PNG') }, svgIcon('camera', 13)),
      t('抓帧 PNG（含当前可见动效卡）'),
    )
    this.captureBtn.onclick = () => this.callbacks.onCaptureFrame()

    this.reviewBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('在此窗口中审片') }, svgIcon('eye', 13)),
      t('在此窗口中满幅审片（复用 WebGL2 画布）'),
    )
    this.reviewBtn.onclick = () => this.openInWindowReview()

    this.fsBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('显示器全屏审片') }, svgIcon('expand', 13)),
      t('显示器全屏审片'),
    )
    this.fsBtn.onclick = () => this.toggleFullscreenReview()

    this.transportBar = el(
      'div',
      { className: 'vs-transport-bar' },
      el('div', { className: 'vs-transport-group' }, this.stepBackBtn, this.playBtn, this.stepFwdBtn, this.timeReadout),
      el('div', { className: 'vs-transport-group' }, this.rateSelect, this.muteBtn, this.qualityBtn, this.captureBtn, this.reviewBtn, this.fsBtn),
    )

    this.root = el(
      'section',
      { className: 'vs-monitor-pane' },
      el('div', { className: 'vs-monitor-stage-wrap' }, this.stageBox),
      this.transportBar,
    )

    // In-window full-bleed review layer (z-index: 136), reusing exact TimelinePlayer canvas via mountTo().
    this.reviewStageHost = el('div', { className: 'vs-review-viewport' })
    this.exitReviewBtn = el('button', { type: 'button', className: 'btn btn-sm btn-secondary' }, svgIcon('collapse', 12), t('退出审片 (Esc)'))
    this.exitReviewBtn.onclick = () => this.closeInWindowReview()
    this.reviewPlayBtn = el('button', { type: 'button', className: 'btn btn-sm btn-primary' }, svgIcon('play', 12), t('播放 / 暂停'))
    this.reviewPlayBtn.onclick = () => this.callbacks.onPlayPause()
    this.reviewTitleEl = el('span', { className: 'vs-review-title' }, t('审片模式 · 零重解码画布复用'))
    this.reviewBackdrop = el(
      'div',
      { className: 'vs-review-overlay', hidden: true, role: 'dialog', 'aria-label': t('窗口审片模式') },
      el('div', { className: 'vs-review-topbar' }, this.reviewTitleEl, el('div', { className: 'vs-actions' }, this.reviewPlayBtn, this.exitReviewBtn)),
      this.reviewStageHost,
    )
    document.body.append(this.reviewBackdrop)

    this.stageBox.addEventListener('click', event => this.handleStageClick(event))
    this.stageBox.addEventListener('contextmenu', event => this.handleContextMenu(event))
    this.player.mountTo(this.viewportHost)
    this.renderOverlays()
    this.unsubscribeLocale = subscribeVideoStudioLocale(() => {
      this.syncChromeLabels()
      this.renderOverlays()
    })
  }

  private syncChromeLabels(): void {
    this.playBtn.setAttribute('aria-label', t('播放或暂停'))
    this.playBtn.dataset.vsTip = t('播放 / 暂停 (Space)')
    this.stepBackBtn.setAttribute('aria-label', t('上一帧'))
    this.stepBackBtn.dataset.vsTip = t('上一帧 (Left)')
    this.stepFwdBtn.setAttribute('aria-label', t('下一帧'))
    this.stepFwdBtn.dataset.vsTip = t('下一帧 (Right)')
    this.rateSelect.setAttribute('aria-label', t('播放倍速'))
    this.muteBtn.setAttribute('aria-label', t('静音切换'))
    this.muteBtn.dataset.vsTip = t('静音 / 取消静音')
    this.qualityBtn.textContent = this.previewMode === 'proxy' ? t('480p 代理') : t('原片流')
    this.qualityBtn.dataset.vsTip = t('切换代理流与原片流（保持当前播放头）')
    this.captureBtn.setAttribute('aria-label', t('抓取当前预览帧 PNG'))
    this.captureBtn.dataset.vsTip = t('抓帧 PNG（含当前可见动效卡）')
    this.reviewBtn.setAttribute('aria-label', t('在此窗口中审片'))
    this.reviewBtn.dataset.vsTip = t('在此窗口中满幅审片（复用 WebGL2 画布）')
    this.fsBtn.setAttribute('aria-label', t('显示器全屏审片'))
    this.fsBtn.dataset.vsTip = t('显示器全屏审片')
    this.reviewBackdrop.setAttribute('aria-label', t('窗口审片模式'))
    this.reviewTitleEl.textContent = t('审片模式 · 零重解码画布复用')
    this.reviewPlayBtn.replaceChildren(svgIcon('play', 12), t('播放 / 暂停'))
    this.exitReviewBtn.replaceChildren(svgIcon('collapse', 12), t('退出审片 (Esc)'))
  }

  setState(opts: {
    aspect?: StudioAspectPreset
    dualSplitRatio?: number
    toolMode?: StudioToolMode
    isPlaying?: boolean
    muted?: boolean
    playbackRate?: PlaybackRate
    previewMode?: PreviewQualityMode
    playheadUs?: number
    durationUs?: number
    capsules?: readonly StudioIntentCapsule[]
    hasMedia?: boolean
  }): void {
    if (opts.aspect !== undefined && opts.aspect !== this.aspect) {
      this.aspect = opts.aspect
      this.stageBox.dataset.aspect = opts.aspect
    }
    if (opts.dualSplitRatio !== undefined) this.dualSplitRatio = opts.dualSplitRatio
    if (opts.toolMode !== undefined) {
      this.toolMode = opts.toolMode
      this.stageBox.dataset.tool = opts.toolMode
      if (opts.toolMode !== 'annotate') this.pendingPin = null
    }
    if (opts.isPlaying !== undefined && opts.isPlaying !== this.isPlaying) {
      this.isPlaying = opts.isPlaying
      this.playBtn.replaceChildren(svgIcon(this.isPlaying ? 'pause' : 'play', 14))
    }
    if (opts.muted !== undefined && opts.muted !== this.muted) {
      this.muted = opts.muted
      this.muteBtn.replaceChildren(svgIcon(this.muted ? 'mute' : 'volume', 13))
    }
    if (opts.playbackRate !== undefined && opts.playbackRate !== this.playbackRate) {
      this.playbackRate = opts.playbackRate
      this.rateSelect.value = String(opts.playbackRate)
    }
    if (opts.previewMode !== undefined) {
      this.previewMode = opts.previewMode
      this.qualityBtn.textContent = opts.previewMode === 'proxy' ? t('480p 代理') : t('原片流')
    }
    if (opts.playheadUs !== undefined) this.playheadUs = opts.playheadUs
    if (opts.durationUs !== undefined) this.durationUs = opts.durationUs
    if (opts.capsules !== undefined) this.capsules = opts.capsules
    if (opts.hasMedia !== undefined) this.hasMedia = opts.hasMedia

    this.syncChromeLabels()
    this.timeReadout.textContent = `${formatTimecodeUs(this.playheadUs)} / ${formatTimecodeUs(this.durationUs)}`
    this.renderOverlays()
  }

  updateTimeDisplay(playheadUs: number, durationUs: number): void {
    this.playheadUs = playheadUs
    this.durationUs = durationUs
    this.timeReadout.textContent = `${formatTimecodeUs(playheadUs)} / ${formatTimecodeUs(durationUs)}`
  }

  isReviewModeOpen(): boolean {
    return this.reviewOpen
  }

  openInWindowReview(): void {
    if (this.reviewOpen) return
    this.reviewOpen = true
    this.reviewBackdrop.hidden = false
    this.player.mountTo(this.reviewStageHost)
  }

  closeInWindowReview(): void {
    if (!this.reviewOpen) return
    this.reviewOpen = false
    this.reviewBackdrop.hidden = true
    this.player.mountTo(this.viewportHost)
  }

  toggleFullscreenReview(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
      return
    }
    if (typeof this.stageBox.requestFullscreen === 'function') {
      void this.stageBox.requestFullscreen().catch(() => {
        this.openInWindowReview()
      })
    } else {
      this.openInWindowReview()
    }
  }

  private handleStageClick(event: MouseEvent): void {
    if ((event.target as HTMLElement).closest('.vs-pin-btn, .vs-pin-popover, .vs-dual-split-line')) return
    if (this.toolMode !== 'annotate') return
    const rect = this.stageBox.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const x = Math.max(0.04, Math.min(0.96, (event.clientX - rect.left) / rect.width))
    const y = Math.max(0.04, Math.min(0.96, (event.clientY - rect.top) / rect.height))
    this.pendingPin = { x, y }
    this.renderOverlays()
  }

  private handleContextMenu(event: MouseEvent): void {
    event.preventDefault()
    const rect = this.stageBox.getBoundingClientRect()
    const nx = rect.width > 0 ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0.5
    const ny = rect.height > 0 ? Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) : 0.5
    this.callbacks.onOpenContextMenu({
      domain: this.hasMedia ? 'layer' : 'blank',
      clientX: event.clientX,
      clientY: event.clientY,
      heading: this.hasMedia ? t('监视器 · {{region}}', { region: gridName(nx, ny) }) : t('监视器画布'),
      items: [
        {
          id: 'pin-here',
          label: t('在此处落空间批注钉（{{region}}）', { region: gridName(nx, ny) }),
          shortcut: 'A',
          kind: 'ai',
          onSelect: () => {
            this.pendingPin = { x: nx, y: ny }
            this.renderOverlays()
          },
        },
        {
          id: 'open-inspector',
          label: t('打开右侧属性检查器'),
          onSelect: () => this.callbacks.onOpenInspectorForActive(),
        },
        {
          id: 'capture-png',
          label: t('抓取当前帧 PNG（含动效卡）'),
          dividerBefore: true,
          onSelect: () => this.callbacks.onCaptureFrame(),
        },
        {
          id: 'review-window',
          label: t('在此窗口中满幅审片'),
          onSelect: () => this.openInWindowReview(),
        },
        {
          id: 'review-fullscreen',
          label: t('显示器全屏审片'),
          onSelect: () => this.toggleFullscreenReview(),
        },
      ],
    })
  }

  private renderOverlays(): void {
    const nodes: Node[] = []

    if (!this.hasMedia) {
      nodes.push(
        el(
          'div',
          { className: 'vs-monitor-empty' },
          svgIcon('clapperboard', 26),
          el('div', { className: 'vs-monitor-empty-title' }, t('实时监视器就绪（HTTP 206 + WebGL2）')),
          el('p', { className: 'vs-empty' }, t('拖入本地视频或从左侧素材箱双击素材入轨，即可零拷贝实时播放与调色。')),
        ),
      )
    }

    // 9:16_dual interactive draggable 2px --accent split ratio line (20% - 55%)
    if (this.aspect === '9:16_dual') {
      const topPct = Math.round(this.dualSplitRatio * 100)
      const pill = el('span', { className: 'vs-dual-split-pill mono' }, t('上 {{top}}% / 下 {{bottom}}%', { top: topPct, bottom: 100 - topPct }))
      const line = el('div', {
        className: 'vs-dual-split-line',
        role: 'slider',
        tabIndex: 0,
        'aria-label': t('双屏上下分割比例'),
        'aria-valuemin': '20',
        'aria-valuemax': '55',
        'aria-valuenow': String(topPct),
      }, pill)
      line.style.top = `${topPct}%`

      line.onpointerdown = event => {
        event.preventDefault()
        event.stopPropagation()
        const startRatio = this.dualSplitRatio
        let currentRatio = startRatio
        line.setPointerCapture(event.pointerId)
        line.classList.add('is-dragging')
        const onMove = (moveEvt: PointerEvent) => {
          const rect = this.stageBox.getBoundingClientRect()
          if (rect.height <= 0) return
          const raw = (moveEvt.clientY - rect.top) / rect.height
          currentRatio = Math.round(Math.max(0.2, Math.min(0.55, raw)) * 100) / 100
          this.dualSplitRatio = currentRatio
          const pct = Math.round(currentRatio * 100)
          line.style.top = `${pct}%`
          line.setAttribute('aria-valuenow', String(pct))
          pill.textContent = t('上 {{top}}% / 下 {{bottom}}%', { top: pct, bottom: 100 - pct })
          this.callbacks.onDualSplitDrag(currentRatio)
        }
        const onUp = () => {
          line.classList.remove('is-dragging')
          line.removeEventListener('pointermove', onMove)
          line.removeEventListener('pointerup', onUp)
          line.removeEventListener('pointercancel', onUp)
          if (Math.abs(currentRatio - startRatio) >= 0.005) {
            this.callbacks.onDualSplitCommit(startRatio, currentRatio)
          }
        }
        line.addEventListener('pointermove', onMove)
        line.addEventListener('pointerup', onUp)
        line.addEventListener('pointercancel', onUp)
      }
      nodes.push(line)
    }

    // Spatial numbered annotation pins ① ② ③
    for (const cap of this.capsules) {
      if (!cap.normRect) continue
      const cx = cap.normRect.x + cap.normRect.w / 2
      const cy = cap.normRect.y + cap.normRect.h / 2
      const pinBtn = bindTooltip(
        el(
          'button',
          {
            type: 'button',
            className: 'vs-pin-btn',
            'aria-label': t('批注 {{seq}}: {{comment}}', { seq: cap.seqNo, comment: cap.comment }),
          },
          circledNumber(cap.seqNo),
        ),
        `${circledNumber(cap.seqNo)} ${formatTimecodeUs(cap.timeUs)} · ${cap.comment}`,
      )
      pinBtn.style.left = `${(cx * 100).toFixed(2)}%`
      pinBtn.style.top = `${(cy * 100).toFixed(2)}%`
      pinBtn.onclick = event => {
        event.stopPropagation()
        this.callbacks.onSelectCapsule(cap)
      }
      pinBtn.oncontextmenu = event => {
        event.preventDefault()
        event.stopPropagation()
        this.callbacks.onDeleteCapsule(cap.capsuleId)
      }
      nodes.push(pinBtn)
    }

    // Inline spatial comment composer when user drops a new pin
    if (this.pendingPin) {
      const pin = this.pendingPin
      const input = el('input', {
        type: 'text',
        className: 'vs-input',
        placeholder: t('告诉 AI 怎么改「{{region}}」区域…', { region: gridName(pin.x, pin.y) }),
        'aria-label': t('空间批注内容'),
      })
      const save = () => {
        const text = input.value.trim()
        if (!text) return
        const normRect: StudioNormRect = {
          x: Math.max(0, pin.x - 0.06),
          y: Math.max(0, pin.y - 0.06),
          w: 0.12,
          h: 0.12,
        }
        this.pendingPin = null
        this.renderOverlays()
        this.callbacks.onAddSpatialCapsule({ timeUs: this.playheadUs, normRect, comment: text })
      }
      input.onkeydown = event => {
        if (event.key === 'Enter') {
          event.preventDefault()
          save()
        } else if (event.key === 'Escape') {
          this.pendingPin = null
          this.renderOverlays()
        }
      }
      const addBtn = el('button', { type: 'button', className: 'btn btn-sm btn-primary' }, t('攒入意图单'))
      addBtn.onclick = save
      const cancelBtn = el('button', { type: 'button', className: 'btn btn-sm btn-ghost' }, t('取消'))
      cancelBtn.onclick = () => {
        this.pendingPin = null
        this.renderOverlays()
      }

      const pop = el(
        'div',
        { className: 'vs-pin-popover' },
        el('div', { className: 'vs-pin-pop-head mono muted' }, `${formatTimecodeUs(this.playheadUs)} · ${gridName(pin.x, pin.y)}`),
        input,
        el('div', { className: 'vs-actions' }, addBtn, cancelBtn),
      )
      pop.style.left = `${Math.min(72, Math.max(8, pin.x * 100))}%`
      pop.style.top = `${Math.min(74, Math.max(10, pin.y * 100))}%`
      nodes.push(pop)
      queueMicrotask(() => input.focus())
    }

    this.overlayHost.replaceChildren(...nodes)
  }

  destroy(): void {
    this.unsubscribeLocale()
    this.closeInWindowReview()
    this.reviewBackdrop.remove()
  }
}
