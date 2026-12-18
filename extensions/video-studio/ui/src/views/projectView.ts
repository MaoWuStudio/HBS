// SPDX-License-Identifier: MPL-2.0
import { pickMatchingLease, pluginMediaUrl } from '../managedMedia.ts'
import type { VideoStudioBridge } from '../bridge.ts'
import { bindTooltip, circledNumber, el, formatDurationShortUs, formatTimecodeUs, svgIcon } from '../dom.ts'
import { subscribeVideoStudioLocale, t } from '../i18n.ts'
import {
  createTimelinePlayer,
  type CompiledTimelineLike,
  type FancyCaptionStyleId,
  type MotionCardDescriptor,
  type MotionJsonValue,
  type PlaybackRate,
  type PreviewAssetSourceCandidates,
  type PreviewQualityMode,
  type TimelinePlayer,
  createAssetStreamResolverFromMap,
} from '../playback/index.ts'
import {
  ASPECT_OPTIONS,
  MOTION_TEMPLATE_CATALOG,
  applyDirectEditToIntent,
  applyResynthesizedTtsSentenceToIntent,
  basenameOfPath,
  buildStructuredIntentDraft,
  buildTtsSentenceWordTimings,
  bytesToBase64,
  getRecipeById,
  inferMediaMimeFromPath,
  matchTtsSentenceId,
  normalizeAudioMimeAndExt,
  parseDataUrlBase64,
  planTtsVoiceReference,
  stageConsentedVoiceReferenceMedia,
  toggleWordRemovedInIntent,
} from '../state.ts'
import type {
  HbsPluginFileLease,
  HbsWorkspaceSlotsSnapshot,
  StudioAspectPreset,
  StudioAsyncJob,
  StudioCompiledTimeline,
  StudioDirectEdit,
  StudioDrawerTab,
  StudioEditIntent,
  StudioIntentCapsule,
  StudioIntentClip,
  StudioMediaAsset,
  StudioMediaFactIndex,
  StudioMotionCard,
  StudioPaneMode,
  StudioProjectDetail,
  StudioSelection,
  StudioSubject,
  StudioToolMode,
  StudioTopMode,
  VideoProjectSummary,
} from '../types'
import { BrowserCaptureView } from './browserCaptureView.ts'
import { StudioContextMenu, type ContextMenuOpenRequest } from './contextMenu.ts'
import { DirectEditsPopover } from './directEditsPopover.ts'
import { openExportAndQcModal, type ExportModalDialog } from './exportModal.ts'
import { InspectorView } from './inspectorView.ts'
import { MonitorView } from './monitorView.ts'
import { TimelineView } from './timelineView.ts'
import { TranscriptBoardView } from './transcriptBoardView.ts'

export interface ProjectViewCallbacks {
  readonly onBackHome: () => void
  readonly onSwitchProject: (projectId: string) => void
  readonly onToast: (message: string) => void
}

const ISLAND_IDLE_MS = 2400

export class VideoProjectView {
  readonly root: HTMLElement
  private readonly bridge: VideoStudioBridge
  private readonly callbacks: ProjectViewCallbacks
  private readonly player: TimelinePlayer
  private readonly contextMenu: StudioContextMenu
  private readonly editsPopover: DirectEditsPopover
  private readonly monitorView: MonitorView
  private readonly transcriptView: TranscriptBoardView
  private readonly timelineView: TimelineView
  private readonly inspectorView: InspectorView
  private readonly browserView: BrowserCaptureView

  private readonly stageEl: HTMLDivElement
  private readonly islandHostEl: HTMLDivElement
  private readonly drawerEl: HTMLElement
  private readonly upperSplitEl: HTMLDivElement
  private readonly splitDividerEl: HTMLDivElement
  private readonly timelineWrapEl: HTMLDivElement
  private readonly capsuleTrayEl: HTMLDivElement
  private readonly browserContainerEl: HTMLDivElement
  private readonly stageMainEl: HTMLDivElement

  private project: StudioProjectDetail | null = null
  private allProjects: readonly VideoProjectSummary[] = []
  private workspaceSlots: HbsWorkspaceSlotsSnapshot | null = null
  private intent: StudioEditIntent | null = null
  private compiled: StudioCompiledTimeline | null = null
  private facts: StudioMediaFactIndex[] = []
  private jobs: StudioAsyncJob[] = []
  private capsules: StudioIntentCapsule[] = []
  private subjects: StudioSubject[] = []
  private leaseByAssetId = new Map<string, HbsPluginFileLease>()

  private topMode: StudioTopMode = 'stage'
  private paneMode: StudioPaneMode = 'words'
  private drawerOpen = true
  private drawerTab: StudioDrawerTab = 'pool'
  private toolMode: StudioToolMode = 'select'
  private selection: StudioSelection = null
  private lastTurnId: string | null = null
  private isPlaying = false
  private muted = false
  private playbackRate: PlaybackRate = 1
  private previewMode: PreviewQualityMode = 'proxy'
  private playheadUs = 0
  private leftPanePct = 42
  private islandsIdle = false
  private narrowStage = false
  private capsuleExtraInput = ''
  private rawPreviewOpen = false
  private expandedPoolGroups = new Set<string>(['spine', 'broll', 'audio', 'still'])
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private jobPollTimer: ReturnType<typeof setInterval> | undefined
  private jobPollInFlight = false
  private resolvedPreviewUrlByAssetId = new Map<string, string>()
  private voiceRefMediaCache = new Map<string, string>()
  private resizeObserver: ResizeObserver | null = null
  private auditionAudio: HTMLAudioElement | null = null
  private activeExportModal: ExportModalDialog | null = null
  private readonly unsubscribeLocale: () => void

  constructor(bridge: VideoStudioBridge, callbacks: ProjectViewCallbacks) {
    this.bridge = bridge
    this.callbacks = callbacks
    this.contextMenu = new StudioContextMenu()
    this.editsPopover = new DirectEditsPopover({
      onUndoOne: edit => {
        void this.handleUndoDirectEdit(edit.editId)
      },
      onUndoAll: () => {
        void this.handleUndoAllDirectEdits()
      },
      onUndoLatest: () => {
        void this.handleUndoDirectEdit()
      },
    })

    this.player = createTimelinePlayer({
      onTimeUpdate: (currentUs, totalUs) => {
        this.playheadUs = currentUs
        this.monitorView.updateTimeDisplay(currentUs, totalUs)
        this.timelineView.updatePlayhead(currentUs)
      },
      onPlayStateChange: playing => {
        this.isPlaying = playing
        this.monitorView.setState({ isPlaying: playing })
      },
      onSeamAuditionEnded: win => {
        this.callbacks.onToast(
          t('接缝试听完成（{{start}} – {{end}}）', {
            start: formatTimecodeUs(win.startUs),
            end: formatTimecodeUs(win.endUs),
          }),
        )
      },
      onPreviewModeChanged: mode => {
        this.previewMode = mode
        this.monitorView.setState({ previewMode: mode })
      },
      onError: error => {
        this.callbacks.onToast(error.message)
      },
    })

    this.monitorView = new MonitorView(this.player, {
      onPlayPause: () => this.togglePlayPause(),
      onStepFrame: delta => {
        void this.player.stepFrame(delta)
      },
      onSeekUs: us => {
        this.playheadUs = us
        void this.player.seekUs(us)
        this.timelineView.updatePlayhead(us)
        this.transcriptView.setState({ playheadUs: us })
      },
      onRateChange: rate => {
        this.playbackRate = rate
        this.player.setPlaybackRate(rate)
      },
      onToggleMute: () => {
        this.muted = !this.muted
        this.player.setMuted(this.muted)
        this.monitorView.setState({ muted: this.muted })
      },
      onPreviewModeChange: mode => {
        this.previewMode = mode
        void this.player.setPreviewMode(mode)
        this.renderIslands()
      },
      onDualSplitDrag: ratio => {
        this.player.setDualScreenSplitRatio(ratio)
      },
      onDualSplitCommit: (fromRatio, toRatio) => {
        void this.pushDirectEditAndApply({
          pathKey: 'dualScreenSplitRatio',
          targetLabel: t('9:16 双屏分割线'),
          timecodeLabel: formatTimecodeUs(this.playheadUs),
          fromValue: fromRatio,
          toValue: toRatio,
          fromLabel: `${Math.round(fromRatio * 100)}%`,
          toLabel: `${Math.round(toRatio * 100)}%`,
        })
      },
      onAddSpatialCapsule: input => {
        void this.upsertCapsule({
          source: 'monitor',
          timeUs: input.timeUs,
          comment: input.comment,
          normRect: input.normRect,
        })
      },
      onSelectCapsule: cap => {
        this.playheadUs = cap.timeUs
        void this.player.seekUs(cap.timeUs)
        this.callbacks.onToast(`${circledNumber(cap.seqNo)} ${cap.comment}`)
      },
      onDeleteCapsule: capsuleId => {
        void this.deleteCapsule(capsuleId)
      },
      onCaptureFrame: () => {
        void this.captureCurrentFramePng()
      },
      onOpenContextMenu: req => this.contextMenu.open(req),
      onOpenInspectorForActive: () => {
        if (!this.selection && this.intent?.clips[0]) {
          this.selection = { kind: 'clip', clipId: this.intent.clips[0].clipId }
        }
        this.inspectorView.setState({ open: true, selection: this.selection })
      },
    })

    this.transcriptView = new TranscriptBoardView({
      onSeekUs: us => {
        this.playheadUs = us
        void this.player.seekUs(us)
        this.timelineView.updatePlayhead(us)
      },
      onToggleWordRemoved: wordId => {
        void this.toggleWordRemoved(wordId)
      },
      onShrinkPauseWord: (wordId, durationUs) => {
        void this.upsertCapsule({
          source: 'transcript',
          timeUs: this.playheadUs,
          comment: t('将停顿 #{{wordId}} 压缩至 {{seconds}}s', {
            wordId,
            seconds: (durationUs / 1_000_000).toFixed(2),
          }),
          wordRange: { startWordId: wordId, endWordId: wordId },
        })
      },
      onResynthesizeTtsSentence: (sentenceId, newText) => this.resynthesizeTtsSentence(sentenceId, newText),
      onSelect: sel => this.setSelection(sel, true),
      onAddWordCapsule: (wordId, timeUs, comment) => {
        void this.upsertCapsule({
          source: 'transcript',
          timeUs,
          comment,
          wordRange: { startWordId: wordId, endWordId: wordId },
        })
      },
      onCancelJob: jobId => {
        void this.cancelAsyncJob(jobId)
      },
      onFillPlaceholderSlot: (clipId, mode) => {
        if (mode === 'pool') {
          this.drawerOpen = true
          this.drawerTab = 'pool'
          this.renderDrawer()
          this.callbacks.onToast(t('请在左侧素材池双击素材，将其填入待补画面槽'))
        } else if (mode === 'motion') {
          this.drawerOpen = true
          this.drawerTab = 'cards'
          this.renderDrawer()
        } else {
          void this.upsertCapsule({
            source: 'timeline',
            timeUs: this.playheadUs,
            shotId: clipId,
            comment: t('请为待补画面槽 {{clipId}} 生成匹配当前剧情与主体风格的空镜画面', { clipId }),
          })
        }
      },
      onInsertMotionAtWord: (wordId, timeUs) => {
        void this.insertBuiltinMotionCard('line-trend-chart', wordId, timeUs)
      },
      onOpenContextMenu: req => this.contextMenu.open(req),
    })

    this.timelineView = new TimelineView({
      onSeekUs: us => {
        this.playheadUs = us
        void this.player.seekUs(us)
        this.timelineView.updatePlayhead(us)
        this.transcriptView.setState({ playheadUs: us })
      },
      onSelect: sel => this.setSelection(sel, true),
      onAuditionSeam: seamTimeUs => {
        void this.player.auditionSeam(seamTimeUs, 1.5)
      },
      onSplitClipAtUs: (clipId, splitUs) => {
        void this.splitClipAtUs(clipId, splitUs)
      },
      onRequestAiTailExtend: input => {
        void this.handleAiTailExtend(input)
      },
      onAddChapterAtUs: timeUs => {
        void this.addChapterAtUs(timeUs)
      },
      onAddTimelineCapsule: (timeUs, comment, shotId) => {
        void this.upsertCapsule({
          source: 'timeline',
          timeUs,
          comment,
          ...(shotId ? { shotId } : {}),
        })
      },
      onOpenContextMenu: req => this.contextMenu.open(req),
    })

    this.inspectorView = new InspectorView({
      onClose: () => {
        this.inspectorView.setState({ open: false })
        this.renderIslands()
      },
      onLiveClipEffect: (clipId, patch) => {
        this.player.setLiveEffectsOverride(clipId, patch)
        if (patch.dualScreenSplitRatio !== undefined) {
          this.player.setDualScreenSplitRatio(patch.dualScreenSplitRatio)
          this.monitorView.setState({ dualSplitRatio: patch.dualScreenSplitRatio })
        }
      },
      onCommitDirectEdit: input => {
        void this.pushDirectEditAndApply(input)
      },
      onLiveCaptionStyle: styleId => {
        this.player.setCaptionOptions({ styleId: styleId as FancyCaptionStyleId })
      },
      onResynthesizeTtsSentence: (sentenceId, newText, styleHint) =>
        this.resynthesizeTtsSentence(sentenceId, newText, styleHint),
      onLiveMotionCardChange: (cardId, params, tokenOverrides) => {
        const ov = this.compiled?.overlays.find(o => o.motionCardId === cardId)
        if (ov) {
          this.player.configureMotionCard(
            ov.overlayId,
            params as Readonly<Record<string, MotionJsonValue>>,
            tokenOverrides,
          )
        }
      },
      onPatchMotionCardParams: (cardId, paramsPatch) => this.patchMotionCardParams(cardId, paramsPatch),
      onValidateMotionHtml: html => this.validateMotionHtml(html),
      onAuditionSeam: seamTimeUs => {
        void this.player.auditionSeam(seamTimeUs, 1.5)
      },
      onAskAiForSelection: comment => {
        void this.upsertCapsule({
          source: 'timeline',
          timeUs: this.playheadUs,
          comment,
        })
      },
    })

    this.browserView = new BrowserCaptureView(bridge, {
      onExitBrowser: () => {
        this.topMode = 'stage'
        this.syncTopMode()
      },
      onToggleStudioDock: () => {
        void this.toggleStudioDock()
      },
      onCreateQuoteCard: payload => this.createQuoteCardFromBrowser(payload),
      onCaptureImageToPool: payload => this.captureBrowserImageToPool(payload),
      onToast: msg => this.callbacks.onToast(msg),
    })

    this.islandHostEl = el('div', { className: 'vs-island-host' })
    this.drawerEl = el('aside', { className: 'vs-drawer', 'data-open': 'true', 'aria-label': t('素材与动效抽屉') })
    this.splitDividerEl = el('div', { className: 'vs-split-divider', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': t('调整文稿与监视器宽度') })
    this.upperSplitEl = el('div', { className: 'vs-upper-split' }, this.transcriptView.root, this.splitDividerEl, this.monitorView.root)
    this.timelineWrapEl = el('div', { className: 'vs-timeline-wrap' }, this.timelineView.root)
    this.capsuleTrayEl = el('div', { className: 'vs-capsule-tray', hidden: true })

    const centerCol = el('div', { className: 'vs-center-col' }, this.upperSplitEl, this.capsuleTrayEl, this.timelineWrapEl)
    this.stageMainEl = el('div', { className: 'vs-stage-main' }, this.drawerEl, centerCol, this.inspectorView.root)
    this.browserContainerEl = el('div', { className: 'vs-browser-container', hidden: true }, this.browserView.toolbarEl, this.browserView.bodyEl)
    this.stageEl = el('div', { className: 'vs-stage' }, this.islandHostEl, this.stageMainEl, this.browserContainerEl)
    this.root = el('div', { className: 'vs-project-root' }, this.stageEl)

    this.wireSplitDivider()
    this.wireIdleFadeAndResize()
    this.unsubscribeLocale = subscribeVideoStudioLocale(() => {
      this.refreshLocalizedChrome()
    })
    this.stageMainEl.addEventListener('contextmenu', event => {
      if (event.defaultPrevented) return
      event.preventDefault()
      this.contextMenu.open({
        domain: 'blank',
        clientX: event.clientX,
        clientY: event.clientY,
        heading: t('制片舞台'),
        items: [
          { id: 'blank-drawer', label: this.drawerOpen ? t('收起素材箱抽屉') : t('展开素材箱抽屉'), onSelect: () => { this.drawerOpen = !this.drawerOpen; this.renderDrawer(); this.renderIslands() } },
          { id: 'blank-timeline', label: t('切换 96px / 4 层时间轴'), shortcut: 'T', onSelect: () => this.timelineView.toggleExpanded() },
          { id: 'blank-export', label: t('打开导出与接缝质检…'), dividerBefore: true, onSelect: () => this.openExportModal() },
        ],
      })
    })
  }

  private wireSplitDivider(): void {
    this.splitDividerEl.onpointerdown = event => {
      event.preventDefault()
      const startX = event.clientX
      const startPct = this.leftPanePct
      const totalW = Math.max(400, this.upperSplitEl.clientWidth)
      this.splitDividerEl.setPointerCapture(event.pointerId)
      const onMove = (e: PointerEvent) => {
        const dx = e.clientX - startX
        this.leftPanePct = Math.max(24, Math.min(62, startPct + (dx / totalW) * 100))
        this.applyUpperSplitWidth()
      }
      const onUp = () => {
        this.splitDividerEl.removeEventListener('pointermove', onMove)
        this.splitDividerEl.removeEventListener('pointerup', onUp)
      }
      this.splitDividerEl.addEventListener('pointermove', onMove)
      this.splitDividerEl.addEventListener('pointerup', onUp)
    }
  }

  private applyUpperSplitWidth(): void {
    const showLeft = this.paneMode !== 'monitor'
    this.transcriptView.root.hidden = !showLeft
    this.splitDividerEl.hidden = !showLeft
    if (showLeft) {
      this.transcriptView.root.style.flexBasis = `${this.leftPanePct.toFixed(1)}%`
    }
  }

  private wireIdleFadeAndResize(): void {
    const wake = () => {
      if (this.islandsIdle) {
        this.islandsIdle = false
        this.stageEl.dataset.islandsIdle = 'false'
      }
      clearTimeout(this.idleTimer)
      this.idleTimer = setTimeout(() => {
        this.islandsIdle = true
        this.stageEl.dataset.islandsIdle = 'true'
      }, ISLAND_IDLE_MS)
    }
    this.stageEl.addEventListener('pointermove', wake, { passive: true })
    this.stageEl.addEventListener('pointerdown', wake, { passive: true })
    this.stageEl.addEventListener('keydown', wake)
    wake()

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(entries => {
        const w = entries[0]?.contentRect.width ?? this.stageEl.clientWidth
        const narrow = w > 0 && w < 900
        if (narrow !== this.narrowStage) {
          this.narrowStage = narrow
          this.stageEl.dataset.narrow = narrow ? 'true' : 'false'
        }
      })
      this.resizeObserver.observe(this.stageEl)
    }
  }

  updateWorkspaceSlots(snapshot: HbsWorkspaceSlotsSnapshot | null): void {
    this.workspaceSlots = snapshot
    this.browserView.setDockPanelOpen(Boolean(snapshot?.panelOpen))
    this.renderIslands()
  }

  updateFileLeases(leases: readonly HbsPluginFileLease[]): void {
    const active = new Set(leases.map(lease => lease.leaseId))
    for (const [id, lease] of this.leaseByAssetId) if (!active.has(lease.leaseId)) this.leaseByAssetId.delete(id)
  }

  updateProjectsList(projects: readonly VideoProjectSummary[]): void {
    this.allProjects = projects
    this.renderIslands()
  }

  private refreshLocalizedChrome(): void {
    this.drawerEl.setAttribute('aria-label', t('素材与动效抽屉'))
    this.splitDividerEl.setAttribute('aria-label', t('调整文稿与监视器宽度'))
    this.contextMenu.refreshLocale()
    this.editsPopover.refreshLocale()
    this.syncAllChildViews()
    this.browserView.render()
    this.activeExportModal?.refreshLocale()
  }

  onEnvironmentChanged(): void {
    const style = getComputedStyle(document.documentElement)
    const accent = style.getPropertyValue('--accent').trim()
    const surface = style.getPropertyValue('--surface-1').trim()
    const text = style.getPropertyValue('--text-primary').trim()
    if (accent) {
      this.player.setCaptionOptions({ brandPrimaryColor: accent })
      this.player.setMotionTokens({
        '--motion-primary': accent,
        ...(surface ? { '--motion-surface': surface } : {}),
        ...(text ? { '--motion-text': text } : {}),
      })
    }
    this.refreshLocalizedChrome()
  }

  getActiveProjectId(): string | null {
    return this.project?.projectId ?? null
  }

  async loadProject(projectId: string): Promise<void> {
    const [detail, intent, compiled, capsules, jobs, subjectsRes] = await Promise.all([
      this.bridge.callVideoEngine<StudioProjectDetail>('video_workspace', 'get_project', { projectId }),
      this.bridge.callVideoEngine<StudioEditIntent>('video_timeline_compile', 'get_intent', { projectId }),
      this.bridge.callVideoEngine<StudioCompiledTimeline>('video_timeline_compile', 'compile_timeline', { projectId }).catch(() => null),
      this.bridge.callVideoEngine<StudioIntentCapsule[]>('video_workspace', 'list_capsules', { projectId, status: 'draft' }).catch(() => []),
      this.bridge.callVideoEngine<StudioAsyncJob[]>('video_workspace', 'list_jobs', { projectId }).catch(() => []),
      this.bridge.callVideoEngine<{ subjects?: StudioSubject[] }>('video_workspace', 'list_subjects', { projectId }).catch(() => ({ subjects: [] })),
    ])

    if (this.project && this.project.projectId !== detail.projectId) this.leaseByAssetId.clear()
    this.project = detail
    this.intent = intent
    this.compiled = compiled
    this.capsules = capsules
    this.jobs = jobs
    this.subjects = subjectsRes?.subjects ?? []
    await this.hydrateMediaFacts(detail)
    await this.syncPlayerFromTimeline()
    this.syncAllChildViews()
    this.ensureJobPolling()
  }

  private async hydrateMediaFacts(detail: StudioProjectDetail): Promise<void> {
    const nextFacts: StudioMediaFactIndex[] = []
    for (const asset of detail.assets) {
      try {
        const persisted = await this.bridge.callVideoEngine<StudioMediaFactIndex | null>(
          'video_media_facts',
          'get_facts',
          {
            projectId: detail.projectId,
            assetId: asset.assetId,
          },
        )
        if (persisted) {
          nextFacts.push(persisted)
          continue
        }
      } catch {
        // Fall back to signals-only probe when full fact index is unavailable.
      }
      try {
        const signals = await this.bridge.callVideoEngine<StudioMediaFactIndex['signals']>('video_media_facts', 'analyze_signals', {
          projectId: detail.projectId,
          assetId: asset.assetId,
        })
        const existing = this.facts.find(f => f.assetId === asset.assetId)
        nextFacts.push({
          assetId: asset.assetId,
          keyframesUs: existing?.keyframesUs ?? [],
          signals,
          transcript: existing?.transcript ?? { verbatimWords: [], displayWords: [] },
          acousticEvents: existing?.acousticEvents ?? [],
        })
      } catch {
        // Ignore assets whose facts are still generating.
      }
    }
    this.facts = nextFacts
  }

  private buildMotionCardDescriptors(): MotionCardDescriptor[] {
    if (!this.project || !this.compiled) return []
    const boundSubject = this.subjects.find(s => this.intent?.boundSubjectIds.includes(s.id))
    const baseTokens: Record<string, string> = {
      ...(boundSubject?.c1 ? { '--motion-primary': boundSubject.c1 } : {}),
      ...(boundSubject?.c2 ? { '--motion-surface': boundSubject.c2 } : {}),
      ...(boundSubject?.tokens ?? {}),
    }

    const descriptors: MotionCardDescriptor[] = []
    for (const ov of this.compiled.overlays) {
      if (!ov.motionCardId) continue
      const card = this.project.cards.find(c => c.cardId === ov.motionCardId)
      if (!card) continue
      descriptors.push({
        overlayId: ov.overlayId,
        motionCardId: card.cardId,
        outputStartUs: ov.outputStartUs,
        outputEndUs: ov.outputEndUs,
        fadeInUs: ov.fadeInUs,
        fadeOutUs: ov.fadeOutUs,
        html: card.html,
        params: card.params as Readonly<Record<string, MotionJsonValue>>,
        tokens: { ...baseTokens, ...card.tokenOverrides },
      })
    }
    return descriptors
  }

  private resolvePluginMediaUrl(rawUrl: string | undefined): string {
    if (!rawUrl) return ''
    try {
      return new URL(rawUrl, document.baseURI).href
    } catch {
      return rawUrl
    }
  }

  private async syncPlayerFromTimeline(): Promise<void> {
    if (!this.project || !this.compiled) {
      this.monitorView.setState({ hasMedia: false })
      return
    }
    const streamMap = new Map<string, PreviewAssetSourceCandidates>()
    const nextPreviewUrls = new Map<string, string>()

    for (const asset of this.project.assets) {
      const ref = this.project.assetFiles.find(f => f.assetId === asset.assetId)
      const lease = this.leaseByAssetId.get(asset.assetId)

      const mimeType = inferMediaMimeFromPath(asset.sourcePath, asset.role)
      const isDirectFetchMedia = mimeType.startsWith('image/') || mimeType.startsWith('audio/')
      let originalStreamUrl = lease?.streamUrl ?? ''
      let originalByteLength = lease?.size ?? 0
      let proxyStreamUrl: string | undefined
      let proxyByteLength: number | undefined

      if (ref?.source && this.bridge.hasWorkspaceSlots()) {
        try {
          originalStreamUrl = await this.bridge.resolveSlotAssetUrl(ref.source)
          if (originalByteLength <= 0 && !isDirectFetchMedia) {
            const head = await fetch(originalStreamUrl, { method: 'HEAD' }).catch(() => null)
            const len = Number(head?.headers.get('content-length') ?? 0)
            if (len > 0) originalByteLength = len
          }
        } catch {
          // Fall back to pluginMediaUrl or lease URL if slot asset resolution fails.
        }
      }
      if ((!originalStreamUrl || (!isDirectFetchMedia && originalByteLength <= 0)) && ref?.pluginMediaUrl) {
        const pluginUrl = this.resolvePluginMediaUrl(ref.pluginMediaUrl)
        if (pluginUrl) {
          originalStreamUrl = pluginUrl
          if (!isDirectFetchMedia && originalByteLength <= 0) {
            const head = await fetch(originalStreamUrl, { method: 'HEAD' }).catch(() => null)
            const len = Number(head?.headers.get('content-length') ?? 0)
            if (len > 0) originalByteLength = len
          }
        }
      }
      if ((ref?.proxy || ref?.pluginProxyUrl) && !isDirectFetchMedia) {
        try {
          proxyStreamUrl = ref.proxy ? await this.bridge.resolveSlotAssetUrl(ref.proxy) : pluginMediaUrl(ref.pluginProxyUrl)
          if (!proxyStreamUrl) throw Error(t('素材不可用，请重新导入。'))
          const head = await fetch(proxyStreamUrl, { method: 'HEAD' }).catch(() => null)
          const len = Number(head?.headers.get('content-length') ?? 0)
          if (len > 0) proxyByteLength = len
        } catch {
          proxyStreamUrl = undefined
        }
      }
      if ((!originalStreamUrl || !isDirectFetchMedia && !originalByteLength) && proxyStreamUrl && proxyByteLength) {
        originalStreamUrl = proxyStreamUrl
        originalByteLength = proxyByteLength
      }
      if (originalStreamUrl) {
        nextPreviewUrls.set(asset.assetId, originalStreamUrl)
      }
      if (originalStreamUrl && (isDirectFetchMedia || originalByteLength > 0)) {
        streamMap.set(asset.assetId, {
          assetId: asset.assetId,
          originalStreamUrl,
          originalByteLength: Math.max(1, originalByteLength),
          mimeType,
          ...(proxyStreamUrl && proxyByteLength ? { proxyStreamUrl, proxyByteLength } : {}),
        })
      }
    }
    this.resolvedPreviewUrlByAssetId = nextPreviewUrls

    const motionCards = this.buildMotionCardDescriptors()
    const hasPlayableVideo = this.compiled.videoSegments.some(seg => streamMap.has(seg.assetId))
    const hasPlayableAudio = this.compiled.audioSegments.some(seg => streamMap.has(seg.assetId))
    const hasMotion = motionCards.length > 0

    if (!hasPlayableVideo && !hasPlayableAudio && !hasMotion) {
      this.monitorView.setState({
        hasMedia: false,
        aspect: this.intent?.aspect ?? '16:9',
        durationUs: this.compiled.totalDurationUs,
      })
      return
    }

    const resolver = createAssetStreamResolverFromMap(streamMap)
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()
    await this.player.loadTimeline(this.compiled as unknown as CompiledTimelineLike, resolver, {
      motionCards,
      preservePlayhead: true,
      captionOptions: {
        styleId: (this.intent?.captionStyle as FancyCaptionStyleId) || 'clear',
        ...(accent ? { brandPrimaryColor: accent } : {}),
      },
      beatGridUs: this.facts.flatMap(f => f.signals.beatGridUs),
    })

    const splitRatio = this.intent?.clips[0]?.dualScreenSplitRatio ?? 0.35
    this.monitorView.setState({
      hasMedia: true,
      aspect: this.intent?.aspect ?? '16:9',
      dualSplitRatio: splitRatio,
      durationUs: this.compiled.totalDurationUs,
    })
  }

  private ensureJobPolling(): void {
    clearInterval(this.jobPollTimer)
    this.jobPollTimer = undefined
    const hasRunning = this.jobs.some(j => j.status === 'running' || j.status === 'queued')
    if (!hasRunning || !this.project) return
    const projectId = this.project.projectId
    this.jobPollTimer = setInterval(() => {
      if (this.jobPollInFlight || this.project?.projectId !== projectId) return
      this.jobPollInFlight = true
      void this.bridge
        .callVideoEngine<StudioAsyncJob[]>('video_workspace', 'list_jobs', { projectId })
        .then(nextJobs => {
          const prevStatusById = new Map(this.jobs.map(j => [j.jobId, j.status]))
          const newlyCompleted = nextJobs.filter(
            j => j.status === 'completed' && prevStatusById.get(j.jobId) !== 'completed',
          )
          const newlyFailed = nextJobs.filter(
            j => j.status === 'failed' && prevStatusById.get(j.jobId) !== 'failed',
          )
          this.jobs = nextJobs
          for (const failed of newlyFailed) {
            this.callbacks.onToast(
              t('后台任务 {{kind}} 失败：{{error}}', {
                kind: failed.kind,
                error: failed.errorMessage || t('未知错误'),
              }),
            )
          }
          if (newlyCompleted.some(j => j.kind === 'ingest_leased_file')) {
            this.callbacks.onToast(t('素材导入分析完成，已同步主叙事轨与代理任务'))
          }
          if (!nextJobs.some(j => j.status === 'running' || j.status === 'queued')) {
            clearInterval(this.jobPollTimer)
            this.jobPollTimer = undefined
          }
          if (newlyCompleted.length > 0) {
            void this.loadProject(projectId)
          } else {
            this.transcriptView.setState({ jobs: this.jobs })
          }
        })
        .catch(() => {
          clearInterval(this.jobPollTimer)
          this.jobPollTimer = undefined
        })
        .finally(() => {
          this.jobPollInFlight = false
        })
    }, 400)
  }

  async ingestLeases(leases: readonly HbsPluginFileLease[], role: StudioMediaAsset['role'] = 'spine'): Promise<void> {
    if (!this.project || leases.length === 0) return
    const projectId = this.project.projectId
    for (const lease of leases) {
      this.callbacks.onToast(t('正在零拷贝导入 {{name}}…', { name: lease.name }))
      const job = await this.bridge.callVideoEngine<StudioAsyncJob>('video_media_facts', 'ingest_leased_file', {
        projectId,
        leaseId: lease.leaseId,
        role,
        autoBootstrap: role === 'spine',
      })
      const assetId = (job.payload as { assetId?: string } | null)?.assetId
      if (assetId) this.leaseByAssetId.set(assetId, lease)
    }
    await this.loadProject(projectId)
  }

  private async appendAssetToSpine(assetId: string, durationUs: number): Promise<void> {
    if (!this.project || !this.intent) return
    const asset = this.project.assets.find(a => a.assetId === assetId)
    const effectiveDurationUs =
      asset?.role === 'still' && durationUs <= 0 ? 3_000_000 : Math.max(500_000, Math.round(durationUs))
    const clipId = `clip-${Math.random().toString(36).slice(2, 8)}`
    const newClip: StudioIntentClip = {
      clipId,
      assetId,
      sourceStartUs: 0,
      sourceEndUs: effectiveDurationUs,
      speed: 1,
      volumeDb: 0,
      muted: false,
      voiceDenoise: false,
      lutId: null,
      lutIntensity: 0,
      exposure: 0,
      contrast: 0,
      temperature: 0,
      cameraPreset: 'none',
      zoomScale: 1,
      ...(this.intent.aspect === '9:16_dual' ? { dualScreenSplitRatio: 0.35 } : {}),
      status: 'ready',
    }
    const prevClip = this.intent.clips[this.intent.clips.length - 1]
    const seams = prevClip
      ? [
          ...this.intent.seams,
          {
            seamId: `seam-${Math.random().toString(36).slice(2, 8)}`,
            leftClipId: prevClip.clipId,
            rightClipId: clipId,
            kind: 'hard' as const,
            offsetUs: 0,
            preGuardUs: 90_000,
            postGuardUs: 120_000,
          },
        ]
      : this.intent.seams

    const nextSpine =
      this.intent.clips.length === 0 && this.intent.spineSource.kind === 'chunked_tts' && this.intent.spineSource.sentences.length === 0
        ? { kind: 'video_audio' as const, assetId, hasCameraTrack: true }
        : this.intent.spineSource

    await this.commitIntentAndRecompile(
      { ...this.intent, spineSource: nextSpine, clips: [...this.intent.clips, newClip], seams },
      t('添加素材片段 {{id}}', { id: assetId.slice(0, 8) }),
    )
  }

  private async insertStillImageOverlay(assetId: string, durationUs = 3_000_000): Promise<void> {
    if (!this.project || !this.intent) return
    if (this.intent.clips.length === 0) {
      await this.appendAssetToSpine(assetId, durationUs)
      this.callbacks.onToast(t('主轨为空，已将图片作为 3.0s 主画面片段加入时间线'))
      return
    }
    const totalUs = this.compiled?.totalDurationUs ?? durationUs
    const maxStart = Math.max(0, totalUs - 200_000)
    const beginUs = Math.min(maxStart, Math.max(0, Math.round(this.playheadUs)))
    const endUs = Math.min(totalUs, Math.max(beginUs + 200_000, beginUs + Math.round(durationUs)))
    const overlayId = `ov-${Math.random().toString(36).slice(2, 8)}`
    const anchorToken = `unanchored-${overlayId}`
    await this.commitIntentAndRecompile(
      {
        ...this.intent,
        overlays: [
          ...this.intent.overlays,
          {
            overlayId,
            kind: 'image',
            anchorStartWordId: anchorToken,
            anchorEndWordId: anchorToken,
            fallbackStartUs: beginUs,
            fallbackEndUs: endUs,
            assetId,
            fitMode: 'trim',
            fadeInUs: 200_000,
            fadeOutUs: 200_000,
          },
        ],
      },
      t('插入图片覆叠 {{id}}', { id: assetId.slice(0, 8) }),
    )
    this.callbacks.onToast(t('已将图片素材作为覆叠插入时间线，可直接预览并导出成片'))
  }

  private async commitIntentAndRecompile(nextIntent: StudioEditIntent, summary: string): Promise<void> {
    if (!this.project) return
    const latestIntent = await this.bridge
      .callVideoEngine<StudioEditIntent>('video_timeline_compile', 'get_intent', { projectId: this.project.projectId })
      .catch(() => null)
    const alignedIntent: StudioEditIntent = latestIntent
      ? { ...nextIntent, revision: latestIntent.revision }
      : nextIntent
    const res = await this.bridge.callVideoEngine<{ turnId: string; intent: StudioEditIntent }>(
      'video_timeline_compile',
      'commit_intent',
      { projectId: this.project.projectId, intent: alignedIntent, summary },
    )
    this.lastTurnId = res.turnId
    this.intent = res.intent
    this.compiled = await this.bridge.callVideoEngine<StudioCompiledTimeline>('video_timeline_compile', 'compile_timeline', {
      projectId: this.project.projectId,
    })
    await this.syncPlayerFromTimeline()
    this.syncAllChildViews()
  }

  private async pushDirectEditAndApply(input: {
    readonly pathKey: string
    readonly targetLabel: string
    readonly timecodeLabel: string
    readonly fromValue: unknown
    readonly toValue: unknown
    readonly fromLabel: string
    readonly toLabel: string
  }): Promise<void> {
    if (!this.project || !this.intent) return
    await this.bridge.callVideoEngine('video_workspace', 'push_direct_edit', {
      projectId: this.project.projectId,
      edit: input,
      coalesceWindowMs: 400,
    })
    const updatedIntent = applyDirectEditToIntent(this.intent, input.pathKey, input.toValue)
    await this.commitIntentAndRecompile(updatedIntent, t('直改：{{target}}', { target: input.targetLabel }))
    const detail = await this.bridge.callVideoEngine<StudioProjectDetail>('video_workspace', 'get_project', {
      projectId: this.project.projectId,
    })
    this.project = detail
    this.syncAllChildViews()
  }

  async handleUndoDirectEdit(editId?: string): Promise<void> {
    if (!this.project || !this.intent) return
    const res = await this.bridge.callVideoEngine<{ restore: { pathKey: string; value: unknown } | null }>(
      'video_workspace',
      'undo_direct_edit',
      { projectId: this.project.projectId, ...(editId ? { editId } : {}) },
    )
    if (res.restore && !res.restore.pathKey.startsWith('motion.params:')) {
      const nextIntent = applyDirectEditToIntent(this.intent, res.restore.pathKey, res.restore.value)
      await this.commitIntentAndRecompile(nextIntent, t('撤销直改：{{pathKey}}', { pathKey: res.restore.pathKey }))
    }
    await this.loadProject(this.project.projectId)
    this.callbacks.onToast(t('已撤销直改记录'))
  }

  private async handleUndoAllDirectEdits(): Promise<void> {
    if (!this.project || !this.intent) return
    const restored = await this.bridge.callVideoEngine<Array<{ pathKey: string; value: unknown }>>(
      'video_workspace',
      'undo_all_direct_edits',
      { projectId: this.project.projectId },
    )
    let nextIntent = this.intent
    let mutated = false
    for (const item of restored) {
      if (!item.pathKey.startsWith('motion.params:')) {
        nextIntent = applyDirectEditToIntent(nextIntent, item.pathKey, item.value)
        mutated = true
      }
    }
    if (mutated) {
      await this.commitIntentAndRecompile(nextIntent, t('撤销全部直改'))
    }
    await this.loadProject(this.project.projectId)
    this.callbacks.onToast(t('已撤销全部直改记录'))
  }

  private async handleRollbackLastTurn(): Promise<void> {
    if (!this.project || !this.lastTurnId) return
    try {
      await this.bridge.callVideoEngine('video_timeline_compile', 'rollback_turn', {
        projectId: this.project.projectId,
        turnId: this.lastTurnId,
      })
      this.lastTurnId = null
      await this.loadProject(this.project.projectId)
      this.callbacks.onToast(t('已一键回滚上一轮剪辑快照'))
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('回滚失败'))
    }
  }

  private async toggleWordRemoved(wordId: string): Promise<void> {
    if (!this.intent) return
    const next = toggleWordRemovedInIntent(this.intent, wordId)
    await this.commitIntentAndRecompile(next, t('切换词跳过 #{{wordId}}', { wordId }))
  }

  private stageVoiceReference(
    subject: Extract<StudioSubject, { kind: 'voice' }>,
    slotRelativePaths: readonly string[],
  ): Promise<string> {
    return stageConsentedVoiceReferenceMedia({
      deps: {
        hasWorkspaceSlots: () => this.bridge.hasWorkspaceSlots(),
        resolveSlotAssetUrl: input => this.bridge.resolveSlotAssetUrl(input),
        storePluginMedia: input => this.bridge.storePluginMedia(input),
      },
      slotProjectId: this.project?.projectId ?? this.workspaceSlots?.activeProjectId ?? null,
      subject,
      slotRelativePaths,
      cache: this.voiceRefMediaCache,
    })
  }

  private async resynthesizeTtsSentence(sentenceId: string, newText: string, styleHint?: string): Promise<void> {
    if (!this.project || !this.intent || this.intent.spineSource.kind !== 'chunked_tts') return
    if (!this.bridge.hasModality('tts')) {
      this.callbacks.onToast(t('宿主未启用 TTS 多模态能力，无法重算本句。'))
      return
    }
    const target = this.intent.spineSource.sentences.find(s => matchTtsSentenceId(sentenceId, s.sentenceId))
    if (!target) return
    const projectId = this.project.projectId
    try {
      const voicePlan = planTtsVoiceReference(target.voiceProfileId, this.subjects)
      if (voicePlan.mode === 'blocked_unconsented') {
        this.callbacks.onToast(voicePlan.reason)
        return
      }
      let referenceMediaFile: string | undefined
      let referenceText: string | undefined
      if (voicePlan.mode === 'consented_reference') {
        referenceMediaFile = await this.stageVoiceReference(voicePlan.subject, voicePlan.slotRelativePaths)
        referenceText = voicePlan.referenceText || undefined
      }
      const tts = await this.bridge.runTts({
        text: newText,
        voiceProfileId: target.voiceProfileId,
        styleHint: styleHint ?? target.styleHint,
        ...(referenceMediaFile ? { referenceMediaFile } : {}),
        ...(referenceText ? { referenceText } : {}),
      })
      const mediaUrl = this.resolvePluginMediaUrl(tts.mediaUrl)
      if (!mediaUrl) throw new Error(t('宿主 TTS 未返回可读取的音频地址。'))

      const audioResp = await fetch(mediaUrl)
      if (!audioResp.ok) throw new Error(t('拉取宿主 TTS 音频失败 ({{status}})', { status: audioResp.status }))
      const audioBytes = new Uint8Array(await audioResp.arrayBuffer())
      if (audioBytes.byteLength === 0) throw new Error(t('宿主 TTS 返回的音频数据为空。'))

      const { mimeType, ext } = normalizeAudioMimeAndExt(
        tts.mimeType ?? audioResp.headers.get('content-type') ?? undefined,
        audioBytes,
      )
      const safeSentId = target.sentenceId.replace(/[^a-zA-Z0-9_-]+/gu, '-').replace(/^[.-]+|[.-]+$/gu, '') || 'sentence'
      const receipt = await this.bridge.storePluginMedia({
        name: `tts-${safeSentId}.${ext}`,
        mimeType,
        base64: bytesToBase64(audioBytes),
      })

      const ingested = await this.bridge.callVideoEngine<{
        asset: StudioMediaAsset
        facts: StudioMediaFactIndex
        sourceFile: { readonly rootIndex: number; readonly relativePath: string } | null
        pluginMediaUrl: string
      }>('video_media_facts', 'ingest_plugin_media', {
        projectId,
        fileName: receipt.fileName,
        role: 'spine',
      })

      const probedDurationUs =
        ingested.asset.durationUs > 0
          ? ingested.asset.durationUs
          : Math.max(400_000, Math.round((tts.durationMs ?? newText.length * 220) * 1000))

      const initialWordTimings = buildTtsSentenceWordTimings({
        assetId: ingested.asset.assetId,
        text: newText,
        durationUs: probedDurationUs,
        hostWordTimings: tts.wordTimings,
      })

      const updatedFacts = await this.bridge.callVideoEngine<StudioMediaFactIndex>(
        'video_media_facts',
        'build_dual_transcript',
        {
          projectId,
          assetId: ingested.asset.assetId,
          ttsSentences: [
            {
              sentenceId: target.sentenceId,
              text: newText,
              durationUs: probedDurationUs,
              breathPauseUs: 0,
              wordTimings: initialWordTimings,
            },
          ],
        },
      )

      const newWords = updatedFacts.transcript.verbatimWords
      const canonicalWordTimings = newWords.length
        ? newWords.map(w => ({
            wordId: w.wordId,
            text: w.text,
            startUs: w.startUs,
            endUs: w.endUs,
          }))
        : initialWordTimings

      const oldFact = this.facts.find(f => f.assetId === target.mediaAssetId)
      const oldWords = oldFact?.transcript.verbatimWords ?? []

      const nextIntent = applyResynthesizedTtsSentenceToIntent({
        intent: this.intent,
        sentenceId: target.sentenceId,
        newText,
        newAssetId: ingested.asset.assetId,
        newDurationUs: probedDurationUs,
        newWordTimings: canonicalWordTimings,
        oldWords,
        newWords,
        ...(styleHint !== undefined ? { styleHint } : {}),
      })

      await this.commitIntentAndRecompile(nextIntent, t('分句声纹改字重算 ({{sentenceId}})', { sentenceId: target.sentenceId }))
      await this.loadProject(projectId)
      this.callbacks.onToast(t('本句已纳入新声纹音频，替换主轨音源并顺延对齐锚定覆叠'))
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('声纹重算失败'))
    }
  }

  private async insertBuiltinMotionCard(templateId: string, anchorWordId?: string, startUs?: number): Promise<void> {
    if (!this.project || !this.intent) return
    try {
      const subjectId = this.intent.boundSubjectIds[0] ?? null
      const card = await this.bridge.callVideoEngine<StudioMotionCard>('video_timeline_compile', 'register_motion_card', {
        projectId: this.project.projectId,
        templateId,
        subjectId,
      })
      const beginUs = Math.max(0, Math.round(startUs ?? this.playheadUs))
      const durUs = Math.round(card.schema.defaultDurationSec * 1_000_000)
      const overlayId = `ov-${Math.random().toString(36).slice(2, 8)}`
      const wordId = anchorWordId || 'w0'
      const nextIntent: StudioEditIntent = {
        ...this.intent,
        overlays: [
          ...this.intent.overlays,
          {
            overlayId,
            kind: templateId === 'quote-highlight-doc' ? 'quote_highlight' : 'motion_card',
            anchorStartWordId: wordId,
            anchorEndWordId: wordId,
            fallbackStartUs: beginUs,
            fallbackEndUs: beginUs + durUs,
            motionCardId: card.cardId,
            fitMode: 'trim',
            fadeInUs: 200_000,
            fadeOutUs: 200_000,
          },
        ],
      }
      const cardTitle = t(card.schema.title)
      await this.commitIntentAndRecompile(nextIntent, t('插入动效卡 {{title}}', { title: cardTitle }))
      await this.loadProject(this.project.projectId)
      this.setSelection({ kind: 'motionCard', cardId: card.cardId, overlayId }, true)
      this.callbacks.onToast(t('已插入「{{title}}」，可在右侧属性检查器实时修改参数', { title: cardTitle }))
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('插入动效卡失败'))
    }
  }

  private async patchMotionCardParams(cardId: string, paramsPatch: Record<string, unknown>): Promise<void> {
    if (!this.project) return
    try {
      await this.bridge.callVideoEngine('video_timeline_compile', 'patch_motion_card_params', {
        projectId: this.project.projectId,
        cardId,
        paramsPatch,
      })
      const detail = await this.bridge.callVideoEngine<StudioProjectDetail>('video_workspace', 'get_project', {
        projectId: this.project.projectId,
      })
      this.project = detail
      this.syncAllChildViews()
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('更新动效卡参数失败'))
    }
  }

  private async validateMotionHtml(html: string): Promise<void> {
    try {
      const result = await this.bridge.callVideoEngine<{ ok: boolean; errors?: string[]; warnings?: string[] }>(
        'video_timeline_compile',
        'validate_motion_html',
        { html },
      )
      if (result.ok) {
        this.callbacks.onToast(t('HTML 动效卡静态安全校验通过（{{count}} 条提示）', { count: result.warnings?.length ?? 0 }))
      } else {
        this.callbacks.onToast(t('校验未通过：{{errors}}', { errors: (result.errors ?? []).join('; ') }))
      }
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('校验动效 HTML 失败'))
    }
  }

  private async createQuoteCardFromBrowser(payload: {
    readonly title: string
    readonly outlet: string
    readonly source: string
    readonly paragraphs: readonly string[]
    readonly highlightIndex: number
  }): Promise<void> {
    if (!this.project || !this.intent) return
    const card = await this.bridge.callVideoEngine<StudioMotionCard>('video_timeline_compile', 'register_motion_card', {
      projectId: this.project.projectId,
      templateId: 'quote-highlight-doc',
      subjectId: this.intent.boundSubjectIds[0] ?? null,
      params: {
        title: payload.title,
        outlet: payload.outlet,
        source: payload.source,
        paras: payload.paragraphs.map(text => ({ text })),
        hl: payload.highlightIndex,
      },
    })
    const overlayId = `ov-${Math.random().toString(36).slice(2, 8)}`
    const beginUs = Math.max(0, Math.round(this.playheadUs))
    const durUs = Math.round(card.schema.defaultDurationSec * 1_000_000)
    await this.commitIntentAndRecompile(
      {
        ...this.intent,
        overlays: [
          ...this.intent.overlays,
          {
            overlayId,
            kind: 'quote_highlight',
            anchorStartWordId: 'w0',
            anchorEndWordId: 'w0',
            fallbackStartUs: beginUs,
            fallbackEndUs: beginUs + durUs,
            motionCardId: card.cardId,
            fitMode: 'trim',
            fadeInUs: 200_000,
            fadeOutUs: 200_000,
          },
        ],
      },
      t('浏览器生成报道划线卡：{{title}}', { title: payload.title }),
    )
    await this.loadProject(this.project.projectId)
    this.topMode = 'stage'
    this.syncTopMode()
    this.setSelection({ kind: 'motionCard', cardId: card.cardId, overlayId }, true)
    this.callbacks.onToast(t('报道荧光笔推镜动效卡已回流制片台并打开属性检查器'))
  }

  private async captureBrowserImageToPool(payload: {
    readonly url: string
    readonly title: string
    readonly savedPath?: string | null
    readonly screenshotDataUrl?: string | null
  }): Promise<void> {
    if (!this.project) return
    const parsed = parseDataUrlBase64(payload.screenshotDataUrl ?? '')
    if (!parsed) {
      this.callbacks.onToast(t('未获取到有效网页截图数据，无法存入素材池。'))
      return
    }
    const projectId = this.project.projectId
    const safeBase =
      (payload.title || 'browser-capture')
        .replace(/[^\w\u4e00-\u9fa5-]+/gu, '-')
        .replace(/^[.-]+|[.-]+$/gu, '')
        .slice(0, 36) || 'browser-capture'
    const receipt = await this.bridge.storePluginMedia({
      name: `${safeBase}.${parsed.ext}`,
      mimeType: parsed.mimeType,
      base64: parsed.base64,
    })
    const ingested = await this.bridge.callVideoEngine<{
      asset: StudioMediaAsset
      facts: StudioMediaFactIndex
      sourceFile: { readonly rootIndex: number; readonly relativePath: string } | null
      pluginMediaUrl: string
    }>('video_media_facts', 'ingest_plugin_media', {
      projectId,
      fileName: receipt.fileName,
      role: 'still',
    })
    const loc = payload.savedPath || payload.url || t('当前网页')
    await this.upsertCapsule({
      source: 'monitor',
      timeUs: this.playheadUs,
      comment: t('已从浏览器抓取图片「{{title}}」({{assetId}} · {{location}})，已存入素材池并可作为参考画面挂入当前时间点', {
        title: payload.title,
        assetId: ingested.asset.assetId,
        location: loc,
      }),
    })
    await this.loadProject(projectId)
    this.callbacks.onToast(
      t('已保存授权截图「{{title}}」入素材池（{{width}}×{{height}}）并保留批注胶囊', {
        title: payload.title,
        width: ingested.asset.width,
        height: ingested.asset.height,
      }),
    )
  }

  private async splitClipAtUs(clipId: string, splitOutputUs: number): Promise<void> {
    if (!this.intent || !this.compiled) return
    const seg = this.compiled.videoSegments.find(s => s.clipId === clipId)
    const clip = this.intent.clips.find(c => c.clipId === clipId)
    if (!seg || !clip) return
    const relUs = Math.round((splitOutputUs - seg.outputStartUs) * clip.speed)
    const splitSrcUs = clip.sourceStartUs + relUs
    if (splitSrcUs <= clip.sourceStartUs + 150_000 || splitSrcUs >= clip.sourceEndUs - 150_000) {
      this.callbacks.onToast(t('切点距离片段端点过近'))
      return
    }
    const rightId = `clip-${Math.random().toString(36).slice(2, 8)}`
    const leftClip: StudioIntentClip = { ...clip, sourceEndUs: splitSrcUs }
    const rightClip: StudioIntentClip = { ...clip, clipId: rightId, sourceStartUs: splitSrcUs }
    const nextClips = this.intent.clips.flatMap(c => (c.clipId === clipId ? [leftClip, rightClip] : [c]))
    const nextSeams = [
      ...this.intent.seams.map(s => (s.leftClipId === clipId ? { ...s, leftClipId: rightId } : s)),
      {
        seamId: `seam-${Math.random().toString(36).slice(2, 8)}`,
        leftClipId: clipId,
        rightClipId: rightId,
        kind: 'hard' as const,
        offsetUs: 0,
        preGuardUs: 90_000,
        postGuardUs: 120_000,
      },
    ]
    await this.commitIntentAndRecompile({ ...this.intent, clips: nextClips, seams: nextSeams }, t('时间轴切开片段'))
    this.callbacks.onToast(t('已在播放头切开片段并自动加入语音保护区接缝'))
  }

  private async handleAiTailExtend(input: {
    readonly clipId: string
    readonly assetId: string
    readonly tailPtsUs: number
    readonly extendSec: number
  }): Promise<void> {
    if (!this.project) return
    let framePath = ''
    try {
      const job = await this.bridge.callVideoEngine<StudioAsyncJob>('video_media_facts', 'extract_boundary_frame', {
        projectId: this.project.projectId,
        assetId: input.assetId,
        ptsUs: Math.max(0, Math.round(input.tailPtsUs)),
      })
      for (let i = 0; i < 20; i++) {
        const latest = await this.bridge.callVideoEngine<StudioAsyncJob>('video_workspace', 'get_job', {
          projectId: this.project.projectId,
          jobId: job.jobId,
        })
        if (latest.status === 'completed') {
          framePath = String((latest.result as { path?: string } | null)?.path ?? '')
          break
        }
        if (latest.status === 'failed' || latest.status === 'cancelled') break
        await new Promise(resolve => setTimeout(resolve, 200))
      }
    } catch {
      // Fallback to capsule without extracted frame if ffmpeg isn't available yet.
    }
    const extendSecText = input.extendSec.toFixed(1)
    const comment = framePath
      ? t('AI 延展补帧 +{{seconds}}s（精准尾帧：{{framePath}}）', { seconds: extendSecText, framePath })
      : t('AI 延展补帧 +{{seconds}}s', { seconds: extendSecText })
    await this.upsertCapsule({
      source: 'timeline',
      timeUs: this.playheadUs,
      shotId: input.clipId,
      comment,
    })
    this.callbacks.onToast(t('已抽尾帧并攒入 AI 延展补帧胶囊 (+{{seconds}}s)', { seconds: extendSecText }))
  }

  private async addChapterAtUs(timeUs: number): Promise<void> {
    if (!this.intent) return
    const idx = this.intent.chapters.length + 1
    const nextChapters = [
      ...this.intent.chapters,
      { chapterId: `ch-${Math.random().toString(36).slice(2, 7)}`, title: t('章节 {{index}}', { index: idx }), startUs: Math.max(0, Math.round(timeUs)) },
    ].sort((a, b) => a.startUs - b.startUs)
    await this.commitIntentAndRecompile({ ...this.intent, chapters: nextChapters }, t('添加章节 {{index}}', { index: idx }))
    this.callbacks.onToast(t('已在 {{timecode}} 添加章节标记', { timecode: formatTimecodeUs(timeUs, false) }))
  }

  private async upsertCapsule(capsule: {
    readonly source: 'monitor' | 'transcript' | 'timeline'
    readonly timeUs: number
    readonly comment: string
    readonly wordRange?: { readonly startWordId: string; readonly endWordId: string }
    readonly shotId?: string
    readonly normRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  }): Promise<void> {
    if (!this.project) return
    await this.bridge.callVideoEngine('video_workspace', 'upsert_capsule', {
      projectId: this.project.projectId,
      capsule,
    })
    this.capsules = await this.bridge.callVideoEngine<StudioIntentCapsule[]>('video_workspace', 'list_capsules', {
      projectId: this.project.projectId,
      status: 'draft',
    })
    this.syncAllChildViews()
  }

  private async deleteCapsule(capsuleId: string): Promise<void> {
    if (!this.project) return
    await this.bridge.callVideoEngine('video_workspace', 'delete_capsule', {
      projectId: this.project.projectId,
      capsuleId,
    })
    this.capsules = await this.bridge.callVideoEngine<StudioIntentCapsule[]>('video_workspace', 'list_capsules', {
      projectId: this.project.projectId,
      status: 'draft',
    })
    this.syncAllChildViews()
  }

  private async cancelAsyncJob(jobId: string): Promise<void> {
    if (!this.project) return
    await this.bridge.callVideoEngine('video_workspace', 'cancel_job', {
      projectId: this.project.projectId,
      jobId,
    })
    this.jobs = await this.bridge.callVideoEngine<StudioAsyncJob[]>('video_workspace', 'list_jobs', {
      projectId: this.project.projectId,
    })
    this.transcriptView.setState({ jobs: this.jobs })
    this.callbacks.onToast(t('已取消后台任务'))
  }

  private async sendCapsulesToSideDraft(): Promise<void> {
    if (!this.project || !this.intent) return
    if (!this.bridge.hasConversationDrafts()) {
      this.callbacks.onToast(t('当前环境未授予 conversationDraftsV1 能力。'))
      return
    }
    const raw = buildStructuredIntentDraft({
      projectTitle: this.project.title,
      projectId: this.project.projectId,
      aspect: this.intent.aspect,
      playheadUs: this.playheadUs,
      capsules: this.capsules,
      directEdits: this.project.directEdits,
      extraInstruction: this.capsuleExtraInput,
      boundSubjects: this.subjects.filter(s => this.intent?.boundSubjectIds.includes(s.id)),
    })
    await this.bridge.insertDraftText(raw, 'side')
    if (this.workspaceSlots?.activeProjectId && !this.workspaceSlots.panelOpen && this.bridge.hasWorkspaceSlots()) {
      await this.bridge.workspaceSlots({ type: 'toggle-panel' }).catch(() => undefined)
    }
    this.capsuleExtraInput = ''
    this.renderCapsuleTray()
    this.callbacks.onToast(t('已将结构化定位意图写入宿主制片会话输入器（未自动发送，请确认后按 Enter）'))
  }

  private async captureCurrentFramePng(): Promise<string | null> {
    try {
      const blob = await this.player.captureFramePng()
      this.callbacks.onToast(t('已抓取当前画面 PNG（{{size}} 字节，含可见动效卡）', { size: blob.size }))
      return URL.createObjectURL(blob)
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('抓帧失败'))
      return null
    }
  }

  private async toggleStudioDock(): Promise<void> {
    if (!this.bridge.hasWorkspaceSlots()) {
      this.callbacks.onToast(t('当前环境未授予 workspaceSlotsV1 能力。'))
      return
    }
    try {
      const next = await this.bridge.workspaceSlots({ type: 'toggle-panel' })
      if (next) this.updateWorkspaceSlots(next)
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('切换制片会话侧栏失败'))
    }
  }

  private openExportModal(): void {
    if (!this.project || !this.intent) return
    const dlg = openExportAndQcModal({
      bridge: this.bridge,
      project: this.project,
      intent: this.intent,
      compiled: this.compiled,
      jobs: this.jobs,
      onAuditionSeam: seamTimeUs => {
        void this.player.auditionSeam(seamTimeUs, 1.5)
      },
      onWidenTightSeam: async (seamId, deltaUs) => {
        if (!this.intent) return
        const nextSeams = this.intent.seams.map(s =>
          s.seamId === seamId ? { ...s, preGuardUs: s.preGuardUs + deltaUs, postGuardUs: s.postGuardUs + deltaUs } : s,
        )
        await this.commitIntentAndRecompile(
          { ...this.intent, seams: nextSeams },
          t('放宽接缝保护区 +{{ms}}ms', { ms: deltaUs / 1000 }),
        )
        this.callbacks.onToast(t('已放宽保护区 +80ms 并完成重编译'))
      },
      onCaptureCoverFrame: () => this.captureCurrentFramePng(),
      onDeliverReceiptToSideDraft: async text => {
        if (!this.bridge.hasConversationDrafts()) return
        await this.bridge.insertDraftText(text, 'side')
        this.callbacks.onToast(t('已将成片回执送入宿主制片会话输入器'))
      },
      onRefreshJobs: async () => {
        if (!this.project) return []
        const next = await this.bridge.callVideoEngine<StudioAsyncJob[]>('video_workspace', 'list_jobs', {
          projectId: this.project.projectId,
        })
        this.jobs = next
        return next
      },
      onToast: msg => this.callbacks.onToast(msg),
    })
    this.activeExportModal = dlg
    dlg.addEventListener('close', () => {
      if (this.activeExportModal === dlg) this.activeExportModal = null
    })
  }

  setSelection(selection: StudioSelection, openInspector = false): void {
    this.selection = selection
    this.timelineView.setState({ selection })
    this.inspectorView.setState({
      selection,
      ...(openInspector ? { open: true } : {}),
    })
    this.renderIslands()
  }

  togglePlayPause(): void {
    if (this.isPlaying) this.player.pause()
    else void this.player.play()
  }

  handleKeyDown(event: KeyboardEvent): boolean {
    const tag = (event.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (event.target as HTMLElement | null)?.isContentEditable) {
      return false
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      void this.handleUndoDirectEdit()
      return true
    }
    if (event.key === 'Escape') {
      if (this.monitorView.isReviewModeOpen()) {
        this.monitorView.closeInWindowReview()
        return true
      }
      if (this.topMode === 'browser') {
        this.topMode = 'stage'
        this.syncTopMode()
        return true
      }
      this.contextMenu.close()
      this.editsPopover.close()
      return false
    }
    if (event.key === ' ') {
      event.preventDefault()
      if (event.shiftKey) {
        const seams = this.compiled?.seams ?? []
        const firstSeam = seams[0]
        if (firstSeam) {
          const nearestSeam = seams.reduce((best, cur) =>
            Math.abs(cur.outputTimeUs - this.playheadUs) < Math.abs(best.outputTimeUs - this.playheadUs) ? cur : best,
          firstSeam)
          void this.player.auditionSeam(nearestSeam.outputTimeUs, 1.5)
        }
      } else {
        this.togglePlayPause()
      }
      return true
    }
    const lower = event.key.toLowerCase()
    if (lower === 'j') {
      void this.player.seekUs(Math.max(0, this.playheadUs - 1_000_000))
      return true
    }
    if (lower === 'k') {
      this.player.pause()
      return true
    }
    if (lower === 'l') {
      void this.player.play()
      return true
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      void this.player.stepFrame(-1)
      return true
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      void this.player.stepFrame(1)
      return true
    }
    if (lower === 'v') {
      this.setToolMode('select')
      return true
    }
    if (lower === 'c') {
      this.setToolMode('cut')
      return true
    }
    if (lower === 'a') {
      this.setToolMode('annotate')
      return true
    }
    if (lower === 'e') {
      this.setToolMode('intent')
      return true
    }
    if (lower === 't') {
      this.timelineView.toggleExpanded()
      return true
    }
    if (lower === 'm') {
      void this.addChapterAtUs(this.playheadUs)
      return true
    }
    return false
  }

  private setToolMode(mode: StudioToolMode): void {
    this.toolMode = mode
    this.monitorView.setState({ toolMode: mode })
    this.timelineView.setState({ toolMode: mode })
    this.renderIslands()
    this.renderCapsuleTray()
  }

  private syncTopMode(): void {
    const isBrowser = this.topMode === 'browser'
    this.islandHostEl.hidden = isBrowser
    this.stageMainEl.hidden = isBrowser
    this.browserContainerEl.hidden = !isBrowser
    if (isBrowser) {
      void this.browserView.refreshState()
    }
  }

  private syncAllChildViews(): void {
    const boundSubjects = this.subjects.filter(s => this.intent?.boundSubjectIds.includes(s.id))
    this.applyUpperSplitWidth()
    this.editsPopover.update(this.project?.directEdits ?? [])
    this.transcriptView.setState({
      paneMode: this.paneMode,
      intent: this.intent,
      compiled: this.compiled,
      facts: this.facts,
      assets: this.project?.assets ?? [],
      jobs: this.jobs,
      capsules: this.capsules,
      boundSubjects,
      playheadUs: this.playheadUs,
    })
    this.monitorView.setState({
      aspect: this.intent?.aspect ?? '16:9',
      dualSplitRatio: this.intent?.clips[0]?.dualScreenSplitRatio ?? 0.35,
      toolMode: this.toolMode,
      isPlaying: this.isPlaying,
      muted: this.muted,
      playbackRate: this.playbackRate,
      previewMode: this.previewMode,
      playheadUs: this.playheadUs,
      durationUs: this.compiled?.totalDurationUs ?? 0,
      capsules: this.capsules,
    })
    this.timelineView.setState({
      intent: this.intent,
      compiled: this.compiled,
      assets: this.project?.assets ?? [],
      facts: this.facts,
      cards: this.project?.cards ?? [],
      selection: this.selection,
      toolMode: this.toolMode,
      playheadUs: this.playheadUs,
    })
    this.inspectorView.setState({
      selection: this.selection,
      intent: this.intent,
      compiled: this.compiled,
      cards: this.project?.cards ?? [],
      subjects: this.subjects,
    })
    this.renderIslands()
    this.renderDrawer()
    this.renderCapsuleTray()
  }

  private renderIslands(): void {
    const panelOpen = Boolean(this.workspaceSlots?.panelOpen)
    const editsCount = this.project?.directEdits.length ?? 0

    // Island 1: Top-Left Nav Island (NEVER fades)
    const backBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('返回首页') }, svgIcon('back', 14)),
      t('返回视频工作坊首页'),
    )
    backBtn.onclick = () => this.callbacks.onBackHome()

    const dockBtn = bindTooltip(
      el(
        'button',
        { type: 'button', className: `btn btn-icon${panelOpen ? ' is-active' : ''}`, 'aria-label': t('展开或收起制片会话侧栏') },
        svgIcon('sidebar', 14),
      ),
      panelOpen ? t('收起宿主制片会话侧栏') : t('展开宿主制片会话侧栏'),
    )
    dockBtn.onclick = () => {
      void this.toggleStudioDock()
    }

    const drawerBtn = bindTooltip(
      el(
        'button',
        { type: 'button', className: `btn btn-icon${this.drawerOpen ? ' is-active' : ''}`, 'aria-label': t('切换素材箱抽屉') },
        svgIcon('folder', 14),
      ),
      this.drawerOpen ? t('收起左侧素材箱') : t('展开左侧素材箱'),
    )
    drawerBtn.onclick = () => {
      this.drawerOpen = !this.drawerOpen
      this.drawerEl.dataset.open = this.drawerOpen ? 'true' : 'false'
      this.renderIslands()
    }

    const projectSelect = el(
      'select',
      { className: 'vs-island-select', 'aria-label': t('切换项目') },
      ...(this.allProjects.length
        ? this.allProjects.map(p => el('option', { value: p.projectId, selected: p.projectId === this.project?.projectId }, p.title))
        : [el('option', { value: this.project?.projectId ?? '' }, this.project?.title ?? t('未命名项目'))]),
    )
    projectSelect.onchange = () => {
      if (projectSelect.value && projectSelect.value !== this.project?.projectId) {
        this.callbacks.onSwitchProject(projectSelect.value)
      }
    }

    const stageModeBtn = el('button', { type: 'button', className: 'vs-island-seg is-active' }, t('制片台'))
    const browserModeBtn = bindTooltip(
      el('button', { type: 'button', className: 'vs-island-seg' }, svgIcon('globe', 12), t('浏览器')),
      t('切至内置浏览器抓取报道与素材回流'),
    )
    browserModeBtn.onclick = () => {
      this.topMode = 'browser'
      this.syncTopMode()
    }

    const paneSpecs: Array<{ id: StudioPaneMode; label: string }> = [
      { id: 'words', label: t('文稿') },
      { id: 'board', label: t('故事板') },
      { id: 'monitor', label: t('满幅') },
    ]
    const paneSwitch = el('div', { className: 'vs-island-segs', role: 'tablist', 'aria-label': t('工作区布局切换') })
    for (const ps of paneSpecs) {
      const btn = el(
        'button',
        { type: 'button', role: 'tab', className: `vs-island-seg${this.paneMode === ps.id ? ' is-active' : ''}`, 'aria-selected': this.paneMode === ps.id ? 'true' : 'false' },
        ps.label,
      )
      btn.onclick = () => {
        this.paneMode = ps.id
        this.applyUpperSplitWidth()
        this.transcriptView.setState({ paneMode: ps.id })
        this.renderIslands()
      }
      paneSwitch.append(btn)
    }

    const navIsland = el(
      'div',
      { className: 'vs-island vs-island-tl' },
      backBtn,
      dockBtn,
      drawerBtn,
      projectSelect,
      el('div', { className: 'vs-island-segs' }, stageModeBtn, browserModeBtn),
      paneSwitch,
    )

    // Island 2: Top-Center Aspect & Recipe Island (fades after 2.4s idle; drops top:44px below 900px)
    const aspectSelect = el(
      'select',
      { className: 'vs-island-select mono', 'aria-label': t('画幅比例') },
      ...ASPECT_OPTIONS.map(opt => el('option', { value: opt.id, selected: opt.id === (this.intent?.aspect ?? '16:9') }, t(opt.label))),
    )
    aspectSelect.onchange = () => {
      const nextAspect = aspectSelect.value as StudioAspectPreset
      const prevAspect = this.intent?.aspect ?? '16:9'
      if (nextAspect !== prevAspect) {
        const prevAspectOpt = ASPECT_OPTIONS.find(opt => opt.id === prevAspect)
        const nextAspectOpt = ASPECT_OPTIONS.find(opt => opt.id === nextAspect)
        void this.pushDirectEditAndApply({
          pathKey: 'aspect',
          targetLabel: t('项目画幅'),
          timecodeLabel: '',
          fromValue: prevAspect,
          toValue: nextAspect,
          fromLabel: prevAspectOpt ? t(prevAspectOpt.label) : prevAspect,
          toLabel: nextAspectOpt ? t(nextAspectOpt.label) : nextAspect,
        })
      }
    }

    const recipe = getRecipeById(this.intent?.recipeId ?? '')
    const boundCount = this.intent?.boundSubjectIds.length ?? 0
    const centerIsland = el(
      'div',
      { className: 'vs-island vs-island-tc is-fader' },
      el('span', { className: 'vs-island-idle-bar', 'aria-hidden': 'true' }),
      el(
        'div',
        { className: 'vs-island-inner' },
        aspectSelect,
        el('span', { className: 'pill' }, t(recipe.title)),
        el('span', { className: 'pill pill-accent' }, boundCount ? t('主体 ({{count}})', { count: boundCount }) : t('默认主题')),
      ),
    )

    // Island 3: Top-Right Action Island (Direct Edits + Rollback + Inspector + Export)
    const editsBtn = bindTooltip(
      el(
        'button',
        { type: 'button', className: `btn btn-sm ${editsCount > 0 ? 'btn-secondary vs-has-edits' : 'btn-ghost'}` },
        el('span', { className: 'vs-edit-dot' }),
        t('{{count}} 处直改 ▾', { count: editsCount }),
      ),
      t('查看并逐条撤销可逆直改记录栈 (Ctrl+Z)'),
    )
    editsBtn.onclick = () => this.editsPopover.toggle(editsBtn)

    const rollbackBtn = this.lastTurnId
      ? bindTooltip(
          el('button', { type: 'button', className: 'btn btn-sm btn-ghost' }, svgIcon('undo', 12), t('回滚此轮')),
          t('一键回滚上一轮剪辑事务快照'),
        )
      : null
    if (rollbackBtn) {
      rollbackBtn.onclick = () => {
        void this.handleRollbackLastTurn()
      }
    }

    const inspBtn = bindTooltip(
      el(
        'button',
        { type: 'button', className: `btn btn-icon${this.inspectorView.isOpen() ? ' is-active' : ''}`, 'aria-label': t('展开或收起右侧属性检查器') },
        svgIcon('sidebarRight', 14),
      ),
      this.inspectorView.isOpen() ? t('收起右侧属性检查器') : t('展开右侧属性检查器'),
    )
    inspBtn.onclick = () => {
      this.inspectorView.setState({ open: !this.inspectorView.isOpen() })
      this.renderIslands()
    }

    const exportBtn = el('button', { type: 'button', className: 'btn btn-sm btn-primary' }, svgIcon('download', 12), t('导出'))
    exportBtn.onclick = () => this.openExportModal()

    const rightIsland = el(
      'div',
      { className: 'vs-island vs-island-tr is-fader' },
      el('span', { className: 'vs-island-idle-bar', 'aria-hidden': 'true' }),
      el('div', { className: 'vs-island-inner' }, editsBtn, rollbackBtn, inspBtn, exportBtn),
    )

    // Island 4: Bottom-Left Tool Island (V / C / A / E)
    const toolSpecs: Array<{ id: StudioToolMode; icon: 'cursor' | 'scissors' | 'pin' | 'sparkles'; tip: string; kbd: string }> = [
      { id: 'select', icon: 'cursor', tip: t('选择与移动 (V)'), kbd: 'V' },
      { id: 'cut', icon: 'scissors', tip: t('切刀拆段 (C)'), kbd: 'C' },
      { id: 'annotate', icon: 'pin', tip: t('空间批注钉 ①②③ (A)'), kbd: 'A' },
      { id: 'intent', icon: 'sparkles', tip: t('意图编辑攒单 (E)'), kbd: 'E' },
    ]
    const toolIsland = el(
      'div',
      { className: 'vs-island vs-island-bl is-fader' },
      el('span', { className: 'vs-island-idle-bar', 'aria-hidden': 'true' }),
      el(
        'div',
        { className: 'vs-island-inner' },
        ...toolSpecs.map(spec => {
          const btn = bindTooltip(
            el(
              'button',
              {
                type: 'button',
                className: `btn btn-icon${this.toolMode === spec.id ? ' is-active' : ''}`,
                'aria-label': spec.tip,
                'aria-pressed': this.toolMode === spec.id ? 'true' : 'false',
              },
              svgIcon(spec.icon, 14),
            ),
            spec.tip,
          )
          btn.onclick = () => this.setToolMode(spec.id)
          return btn
        }),
      ),
    )

    this.islandHostEl.replaceChildren(navIsland, centerIsland, rightIsland, toolIsland)
  }

  private renderDrawer(): void {
    this.drawerEl.dataset.open = this.drawerOpen ? 'true' : 'false'

    const tabs: Array<{ id: StudioDrawerTab; label: string }> = [
      { id: 'pool', label: t('素材池') },
      { id: 'cards', label: t('动效卡') },
      { id: 'voice', label: t('声纹') },
    ]
    const tablist = el('div', { className: 'vs-tablist vs-drawer-tabs', role: 'tablist', 'aria-label': t('左侧素材箱切换') })
    for (const tab of tabs) {
      const btn = el(
        'button',
        { type: 'button', role: 'tab', className: 'vs-tab', 'aria-selected': this.drawerTab === tab.id ? 'true' : 'false' },
        tab.label,
      )
      btn.onclick = () => {
        this.drawerTab = tab.id
        this.renderDrawer()
      }
      tablist.append(btn)
    }

    const scroll = el('div', { className: 'vs-drawer-scroll' })

    if (this.drawerTab === 'pool') {
      const assets = this.project?.assets ?? []
      const groups: Array<{ id: string; label: string; items: StudioMediaAsset[] }> = [
        { id: 'spine', label: t('主叙事轨'), items: assets.filter(a => a.role === 'spine') },
        { id: 'broll', label: t('B-Roll 与分镜'), items: assets.filter(a => a.role === 'broll' || a.role === 'ai_video') },
        { id: 'audio', label: t('配乐与音效'), items: assets.filter(a => a.role === 'bgm' || a.role === 'sfx') },
        { id: 'still', label: t('静帧与图片'), items: assets.filter(a => a.role === 'still') },
      ]

      for (const grp of groups) {
        const open = this.expandedPoolGroups.has(grp.id)
        const grpBtn = el(
          'button',
          { type: 'button', className: 'vs-pool-grp-head' },
          svgIcon(open ? 'chevronDown' : 'chevronRight', 11),
          el('span', { className: 'vs-pool-grp-name' }, grp.label),
          el('span', { className: 'mono muted' }, String(grp.items.length)),
        )
        grpBtn.onclick = () => {
          if (open) this.expandedPoolGroups.delete(grp.id)
          else this.expandedPoolGroups.add(grp.id)
          this.renderDrawer()
        }
        scroll.append(grpBtn)

        if (open) {
          for (const asset of grp.items) {
            const source = this.project?.assetFiles.find(f => f.assetId === asset.assetId)
            const imported = this.jobs.find(job => job.kind === 'ingest_leased_file' && job.status === 'completed'
              && job.payload && typeof job.payload === 'object' && 'assetId' in job.payload && job.payload.assetId === asset.assetId)?.payload
            const storedName = imported && typeof imported === 'object' && 'sourceName' in imported && typeof imported.sourceName === 'string'
              ? imported.sourceName : basenameOfPath(asset.sourcePath)
            const name = this.leaseByAssetId.get(asset.assetId)?.name ?? storedName
            const isStill = asset.role === 'still'
            const dimensions = asset.width ? ` · ${asset.width}×${asset.height}` : ''
            const meta = isStill
              ? `${t('静帧 3.0s')}${dimensions}`
              : `${formatDurationShortUs(asset.durationUs)}${dimensions}`
            const thumbUrl = isStill
              ? this.resolvedPreviewUrlByAssetId.get(asset.assetId)
                ?? this.resolvePluginMediaUrl(
                  this.project?.assetFiles.find(f => f.assetId === asset.assetId)?.pluginMediaUrl,
                )
              : ''
            const thumbNode = thumbUrl
              ? el(
                  'span',
                  { className: 'vs-pool-thumb has-img' },
                  el('img', { src: thumbUrl, alt: name, className: 'vs-pool-thumb-img' }),
                )
              : el('span', { className: 'vs-pool-thumb' }, svgIcon(asset.width > 0 ? 'film' : 'mic', 12))
            const row = el(
              'div',
              { className: 'vs-pool-item', role: 'button', tabIndex: 0, 'data-asset-id': asset.assetId, 'data-role': asset.role },
              thumbNode,
              el(
                'span',
                { className: 'vs-pool-meta' },
                el('span', { className: 'vs-pool-name' }, name),
                el('span', { className: 'vs-pool-sub mono muted' },
                  !source?.source && !source?.pluginMediaUrl && !this.leaseByAssetId.has(asset.assetId)
                    ? t('素材不可用，请重新导入。') : meta),
              ),
              asset.hasBurnedInSubtitles ? el('span', { className: 'pill pill-warning' }, t('旧字幕')) : null,
            )
            row.ondblclick = () => {
              void this.appendAssetToSpine(asset.assetId, asset.durationUs)
            }
            row.oncontextmenu = event => {
              event.preventDefault()
              this.contextMenu.open({
                domain: 'pool',
                clientX: event.clientX,
                clientY: event.clientY,
                heading: name,
                items: [
                  {
                    id: 'pool-append',
                    label: isStill ? t('作为主画面加入时间线 (3.0s)') : t('追加到主叙事轨'),
                    onSelect: () => {
                      void this.appendAssetToSpine(asset.assetId, asset.durationUs)
                    },
                  },
                  ...(isStill
                    ? [
                        {
                          id: 'pool-overlay-image',
                          label: t('作为图片覆叠插入时间线 (3.0s)'),
                          onSelect: () => {
                            void this.insertStillImageOverlay(asset.assetId, 3_000_000)
                          },
                        },
                      ]
                    : []),
                  ...(!isStill
                    ? [
                        ...(this.bridge.hasFileLeases() && this.bridge.hasConversationDrafts() ? [{
                          id: 'pool-astra',
                          label: this.leaseByAssetId.has(asset.assetId) ? t('添加到侧栏草稿') : t('重新关联并添加到侧栏草稿…'),
                          onSelect: () => {
                            const project = this.project
                            const attach = async () => {
                              let lease = this.leaseByAssetId.get(asset.assetId)
                              if (!lease || !(await this.bridge.listFileLeases()).some(item => item.leaseId === lease!.leaseId)) {
                                const url = source?.source ? await this.bridge.resolveSlotAssetUrl(source.source) : pluginMediaUrl(source?.pluginMediaUrl)
                                lease = await pickMatchingLease(this.bridge, url)
                                if (!lease || this.project?.projectId !== project?.projectId) return
                                this.leaseByAssetId.set(asset.assetId, lease)
                                this.renderIslands()
                              }
                              if (this.project?.projectId !== project?.projectId) return
                              await this.bridge.attachReviewLease(lease.leaseId)
                              this.callbacks.onToast(t('已添加到侧栏草稿，右键附件可选择复核方式。'))
                            }
                            void attach().catch(error => {
                              this.leaseByAssetId.delete(asset.assetId)
                              this.callbacks.onToast(error instanceof Error ? error.message : String(error))
                            })
                          },
                        }] : []),
                        {
                          id: 'pool-split',
                          label: t('自动镜头二次拆镜 (scdet)'),
                          onSelect: () => {
                            if (!this.project) return
                            void this.bridge
                              .callVideoEngine('video_media_facts', 'split_broll_shots', {
                                projectId: this.project.projectId,
                                assetId: asset.assetId,
                              })
                              .then(() => this.callbacks.onToast(t('已完成镜头拆镜分析')))
                          },
                        },
                        {
                          id: 'pool-proxy',
                          label: t('生成 480p 轻量代理流'),
                          onSelect: () => {
                            if (!this.project) return
                            void this.bridge
                              .callVideoEngine('video_media_facts', 'start_proxy_job', {
                                projectId: this.project.projectId,
                                assetId: asset.assetId,
                              })
                              .then(() => this.callbacks.onToast(t('已启动 480p 代理转码任务')))
                          },
                        },
                      ]
                    : []),
                  {
                    id: 'pool-quote',
                    label: t('引用素材时间段到制片会话'),
                    dividerBefore: true,
                    onSelect: () => {
                      void this.bridge.quoteTimeRange(
                        {
                          startSec: 0,
                          endSec: (isStill && asset.durationUs <= 0 ? 3_000_000 : asset.durationUs) / 1_000_000,
                          assetLabel: name,
                          assetPath: asset.sourcePath,
                        },
                        'side',
                      )
                    },
                  },
                ],
              })
            }
            row.onkeydown = event => {
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault()
                const rect = row.getBoundingClientRect()
                row.dispatchEvent(new MouseEvent('contextmenu', { clientX: rect.left, clientY: rect.bottom, cancelable: true }))
              }
            }
            scroll.append(row)
          }
        }
      }

      const importBtn = el(
        'button',
        { type: 'button', className: 'vs-pool-drop', disabled: !this.bridge.hasFileLeases() },
        svgIcon('upload', 16),
        el('span', null, t('点击选择或拖入 100MB–2GB 本地素材')),
      )
      importBtn.onclick = () => {
        void this.bridge.pickMediaFiles({ multiSelections: true }).then(picked => {
          if (picked.length) void this.ingestLeases(picked, 'spine')
        })
      }
      scroll.append(importBtn)
    } else if (this.drawerTab === 'cards') {
      const grid = el('div', { className: 'vs-motion-tpl-grid' })
      for (const tpl of MOTION_TEMPLATE_CATALOG) {
        const cardBtn = el(
          'button',
          { type: 'button', className: 'vs-motion-tpl-card' },
          el('span', { className: 'vs-motion-tpl-icon' }, svgIcon(tpl.icon, 18)),
          el('span', { className: 'vs-motion-tpl-name' }, t(tpl.title)),
          el('span', { className: 'vs-motion-tpl-use muted' }, t(tpl.useCase)),
        )
        cardBtn.onclick = () => {
          void this.insertBuiltinMotionCard(tpl.templateId)
        }
        grid.append(cardBtn)
      }
      scroll.append(grid)
    } else {
      const voices = this.subjects.filter((s): s is Extract<StudioSubject, { kind: 'voice' }> => s.kind === 'voice')
      if (voices.length === 0) {
        scroll.append(el('p', { className: 'vs-empty vs-drawer-empty' }, t('当前工作区 .hbs/subjects/ 未配置声纹主体。')))
      } else {
        for (const v of voices) {
          const btn = el(
            'button',
            { type: 'button', className: 'vs-voice-card' },
            el('div', { className: 'vs-voice-head' }, el('span', { className: 'vs-voice-name' }, v.name), el('span', { className: v.consentVerified ? 'pill pill-success' : 'pill pill-warning' }, v.consentVerified ? t('已授权') : t('待授权'))),
            el('span', { className: 'muted vs-voice-sub' }, v.styles.join(' · ') || v.voiceProfileId),
          )
          btn.onclick = () => {
            if (!this.bridge.hasModality('tts')) {
              this.callbacks.onToast(t('宿主未启用 TTS 能力'))
              return
            }
            const voicePlan = planTtsVoiceReference(v.voiceProfileId, [v])
            if (voicePlan.mode !== 'consented_reference') {
              this.callbacks.onToast(voicePlan.mode === 'blocked_unconsented' ? voicePlan.reason : t('声纹未授权'))
              return
            }
            void this.stageVoiceReference(voicePlan.subject, voicePlan.slotRelativePaths)
              .then(referenceMediaFile =>
                this.bridge.runTts({
                  voiceProfileId: v.voiceProfileId,
                  referenceMediaFile,
                  referenceText: voicePlan.referenceText,
                  text: voicePlan.referenceText.slice(0, 28) || t('声纹试听样本。'),
                }),
              )
              .then(res => {
                if (this.auditionAudio) this.auditionAudio.pause()
                this.auditionAudio = new Audio(res.mediaUrl)
                return this.auditionAudio.play()
              })
              .then(() => this.callbacks.onToast(t('正在试听「{{name}}」', { name: v.name })))
              .catch(err => this.callbacks.onToast(err instanceof Error ? err.message : String(err)))
          }
          scroll.append(btn)
        }
      }
    }

    this.drawerEl.replaceChildren(tablist, scroll)
  }

  private renderCapsuleTray(): void {
    const show = this.capsules.length > 0 || this.toolMode === 'intent'
    this.capsuleTrayEl.hidden = !show
    if (!show || !this.project || !this.intent) return

    const chips = el('div', { className: 'vs-capsule-list' })
    for (const cap of this.capsules) {
      const delBtn = bindTooltip(
        el('button', { type: 'button', className: 'vs-chip-x', 'aria-label': t('删除批注 {{seq}}', { seq: cap.seqNo }) }, '×'),
        t('删除并自动重排后续编号'),
      )
      delBtn.onclick = event => {
        event.stopPropagation()
        void this.deleteCapsule(cap.capsuleId)
      }
      const chip = el(
        'span',
        { className: 'vs-capsule-chip' },
        el('span', { className: 'vs-capsule-num' }, circledNumber(cap.seqNo)),
        el('span', { className: 'vs-capsule-time mono muted' }, formatTimecodeUs(cap.timeUs)),
        el('span', { className: 'vs-capsule-text' }, cap.comment),
        delBtn,
      )
      chips.append(chip)
    }

    const input = el('input', {
      type: 'text',
      className: 'vs-input vs-capsule-input',
      value: this.capsuleExtraInput,
      placeholder: t('补充总体剪辑意图（点击右侧送入宿主制片会话输入器，不自动发送）…'),
      'aria-label': t('补充剪辑意图'),
    })
    input.oninput = () => {
      this.capsuleExtraInput = input.value
    }
    input.onkeydown = event => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        void this.sendCapsulesToSideDraft()
      }
    }

    const previewToggle = el(
      'button',
      { type: 'button', className: 'btn btn-sm btn-ghost' },
      this.rawPreviewOpen ? t('收起原文 ▾') : t('智能体收到的原文 ▸'),
    )
    previewToggle.onclick = () => {
      this.rawPreviewOpen = !this.rawPreviewOpen
      this.renderCapsuleTray()
    }

    const sendBtn = el(
      'button',
      { type: 'button', className: 'btn btn-sm btn-primary', disabled: !this.bridge.hasConversationDrafts() },
      svgIcon('send', 12),
      t('送入制片会话'),
    )
    sendBtn.onclick = () => {
      void this.sendCapsulesToSideDraft()
    }

    const rawPreview = this.rawPreviewOpen
      ? el(
          'pre',
          { className: 'vs-pre vs-raw-preview' },
          buildStructuredIntentDraft({
            projectTitle: this.project.title,
            projectId: this.project.projectId,
            aspect: this.intent.aspect,
            playheadUs: this.playheadUs,
            capsules: this.capsules,
            directEdits: this.project.directEdits,
            extraInstruction: this.capsuleExtraInput,
            boundSubjects: this.subjects.filter(s => this.intent?.boundSubjectIds.includes(s.id)),
          }),
        )
      : null

    const trayNodes: Node[] = [chips, el('div', { className: 'vs-capsule-bar' }, input, previewToggle, sendBtn)]
    if (rawPreview) trayNodes.push(rawPreview)
    this.capsuleTrayEl.replaceChildren(...trayNodes)
  }

  destroy(): void {
    this.unsubscribeLocale()
    this.activeExportModal?.close()
    this.activeExportModal = null
    clearTimeout(this.idleTimer)
    clearInterval(this.jobPollTimer)
    this.resizeObserver?.disconnect()
    this.contextMenu.destroy()
    this.editsPopover.destroy()
    this.monitorView.destroy()
    this.player.destroy()
  }
}
