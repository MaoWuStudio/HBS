// SPDX-License-Identifier: MPL-2.0
import { bindTooltip, circledNumber, el, formatDurationShortUs, formatTimecodeUs, svgIcon } from '../dom.ts'
import { t } from '../i18n.ts'
import { matchTtsSentenceId } from '../state.ts'
import type {
  StudioAcousticEvent,
  StudioAsyncJob,
  StudioCompiledTimeline,
  StudioDisplayWord,
  StudioEditIntent,
  StudioIntentCapsule,
  StudioMediaAsset,
  StudioMediaFactIndex,
  StudioPaneMode,
  StudioSelection,
  StudioSubject,
  StudioVerbatimWord,
} from '../types'
import type { ContextMenuOpenRequest } from './contextMenu.ts'

export interface TranscriptBoardCallbacks {
  readonly onSeekUs: (timeUs: number) => void
  readonly onToggleWordRemoved: (wordId: string) => void
  readonly onShrinkPauseWord: (wordId: string, durationUs: number) => void
  readonly onResynthesizeTtsSentence: (sentenceId: string, newText: string) => Promise<void>
  readonly onSelect: (selection: StudioSelection) => void
  readonly onAddWordCapsule: (wordId: string, timeUs: number, comment: string) => void
  readonly onCancelJob: (jobId: string) => void
  readonly onFillPlaceholderSlot: (clipId: string, mode: 'pool' | 'motion' | 'ai_capsule') => void
  readonly onInsertMotionAtWord: (wordId: string, timeUs: number) => void
  readonly onOpenContextMenu: (req: ContextMenuOpenRequest) => void
}

interface SentenceGroup {
  readonly sentenceId: string
  readonly ttsSentenceId: string | null
  readonly speaker: string
  readonly startUs: number
  readonly endUs: number
  readonly words: readonly StudioVerbatimWord[]
  readonly displayWords: readonly StudioDisplayWord[]
  readonly acousticEvents: readonly StudioAcousticEvent[]
  readonly isTtsEditable: boolean
  readonly rawText: string
}

function eventLabel(kind: StudioAcousticEvent['kind']): string {
  switch (kind) {
    case 'laughter':
      return t('笑声高光')
    case 'applause':
      return t('掌声高光')
    case 'scream':
      return t('尖叫高能')
    case 'music':
      return t('音乐段落')
    case 'silence':
      return t('静音停顿')
    case 'speech_burst':
      return t('语速爆发')
  }
}

export class TranscriptBoardView {
  readonly root: HTMLElement
  private readonly callbacks: TranscriptBoardCallbacks

  private paneMode: StudioPaneMode = 'words'
  private subTab: 'words' | 'highlights' = 'words'
  private intent: StudioEditIntent | null = null
  private compiled: StudioCompiledTimeline | null = null
  private facts: readonly StudioMediaFactIndex[] = []
  private assets: readonly StudioMediaAsset[] = []
  private jobs: readonly StudioAsyncJob[] = []
  private capsules: readonly StudioIntentCapsule[] = []
  private boundSubjects: readonly StudioSubject[] = []
  private playheadUs = 0
  private editingSentenceId: string | null = null
  private synthesizingSentenceId: string | null = null
  private enabledHighlightIds = new Set<string>()
  private highlightsInitialized = false

  constructor(callbacks: TranscriptBoardCallbacks) {
    this.callbacks = callbacks
    this.root = el('section', { className: 'vs-left-pane' })
    this.render()
  }

  setState(opts: {
    paneMode?: StudioPaneMode
    intent?: StudioEditIntent | null
    compiled?: StudioCompiledTimeline | null
    facts?: readonly StudioMediaFactIndex[]
    assets?: readonly StudioMediaAsset[]
    jobs?: readonly StudioAsyncJob[]
    capsules?: readonly StudioIntentCapsule[]
    boundSubjects?: readonly StudioSubject[]
    playheadUs?: number
  }): void {
    if (opts.paneMode !== undefined) this.paneMode = opts.paneMode
    if (opts.intent !== undefined) this.intent = opts.intent
    if (opts.compiled !== undefined) this.compiled = opts.compiled
    if (opts.facts !== undefined) {
      this.facts = opts.facts
      if (!this.highlightsInitialized) {
        const events = this.collectAcousticEvents()
        if (events.length > 0) {
          this.highlightsInitialized = true
          for (const ev of events) {
            if (ev.kind !== 'silence') this.enabledHighlightIds.add(ev.id)
          }
        }
      }
    }
    if (opts.assets !== undefined) this.assets = opts.assets
    if (opts.jobs !== undefined) this.jobs = opts.jobs
    if (opts.capsules !== undefined) this.capsules = opts.capsules
    if (opts.boundSubjects !== undefined) this.boundSubjects = opts.boundSubjects
    if (opts.playheadUs !== undefined) this.playheadUs = opts.playheadUs
    this.render()
  }

  private collectAcousticEvents(): StudioAcousticEvent[] {
    const out: StudioAcousticEvent[] = []
    for (const fact of this.facts) {
      for (const ev of fact.acousticEvents) {
        if (ev.kind !== 'silence') out.push(ev)
      }
    }
    return out.sort((a, b) => a.startUs - b.startUs)
  }

  private collectSentences(): SentenceGroup[] {
    const groups: SentenceGroup[] = []
    const ttsSentences = this.intent?.spineSource.kind === 'chunked_tts' ? this.intent.spineSource.sentences : []
    const isTts = ttsSentences.length > 0

    // 1. Prefer real dual-track verbatimWords + displayWords + acousticEvents from MediaFactIndex
    const bySentence = new Map<
      string,
      {
        readonly fact: StudioMediaFactIndex
        readonly words: StudioVerbatimWord[]
      }
    >()
    for (const fact of this.facts) {
      for (const word of fact.transcript.verbatimWords) {
        const entry = bySentence.get(word.sentenceId)
        if (entry) {
          entry.words.push(word)
        } else {
          bySentence.set(word.sentenceId, { fact, words: [word] })
        }
      }
    }

    if (isTts) {
      let cursorUs = 0
      for (const sent of ttsSentences) {
        const seg = this.compiled?.audioSegments.find(a => a.assetId === sent.mediaAssetId)
        const startUs = seg?.outputStartUs ?? cursorUs
        const endUs = seg?.outputEndUs ?? startUs + sent.durationUs

        const matchedFactEntry = Array.from(bySentence.entries()).find(
          ([sid, entry]) =>
            entry.fact.assetId === sent.mediaAssetId || matchTtsSentenceId(sid, sent.sentenceId),
        )
        if (matchedFactEntry) {
          const [, entry] = matchedFactEntry
          const sorted = [...entry.words].sort((a, b) => a.startUs - b.startUs)
          const wordIdSet = new Set(sorted.map(w => w.wordId))
          const displayWords = entry.fact.transcript.displayWords.filter(dw =>
            dw.sourceWordIds.some(id => wordIdSet.has(id)),
          )
          const acousticEvents = entry.fact.acousticEvents.filter(
            ev =>
              ev.kind !== 'silence'
              && (ev.wordIds.some(id => wordIdSet.has(id))
                || (ev.endUs > (sorted[0]?.startUs ?? 0) && ev.startUs < (sorted[sorted.length - 1]?.endUs ?? 0))),
          )
          groups.push({
            sentenceId: sent.sentenceId,
            ttsSentenceId: sent.sentenceId,
            speaker: sorted[0]?.speakerId || sent.voiceProfileId || t('主讲人'),
            startUs,
            endUs,
            words: sorted,
            displayWords,
            acousticEvents,
            isTtsEditable: true,
            rawText: sent.text,
          })
        } else {
          const words: StudioVerbatimWord[] = sent.wordTimings?.length
            ? sent.wordTimings.map(wt => ({
                wordId: wt.wordId,
                sentenceId: sent.sentenceId,
                text: wt.text,
                startUs: startUs + wt.startUs,
                endUs: startUs + wt.endUs,
                speakerId: sent.voiceProfileId,
                isFiller: false,
                isRepetition: false,
                isPause: false,
              }))
            : [
                {
                  wordId: `${sent.sentenceId}_w0`,
                  sentenceId: sent.sentenceId,
                  text: sent.text,
                  startUs,
                  endUs,
                  speakerId: sent.voiceProfileId,
                  isFiller: false,
                  isRepetition: false,
                  isPause: false,
                },
              ]
          groups.push({
            sentenceId: sent.sentenceId,
            ttsSentenceId: sent.sentenceId,
            speaker: sent.voiceProfileId || t('主讲人'),
            startUs,
            endUs,
            words,
            displayWords: words.map(w => ({ wordId: `d-${w.wordId}`, text: w.text, sourceWordIds: [w.wordId] })),
            acousticEvents: [],
            isTtsEditable: true,
            rawText: sent.text,
          })
        }
        cursorUs = endUs + sent.breathPauseUs
      }
      return groups
    }

    if (bySentence.size > 0) {
      for (const [sentenceId, entry] of bySentence.entries()) {
        const sorted = [...entry.words].sort((a, b) => a.startUs - b.startUs)
        const wordIdSet = new Set(sorted.map(w => w.wordId))
        const startUs = sorted[0]?.startUs ?? 0
        const endUs = sorted[sorted.length - 1]?.endUs ?? 0
        const displayWords = entry.fact.transcript.displayWords.filter(dw =>
          dw.sourceWordIds.some(id => wordIdSet.has(id)),
        )
        const acousticEvents = entry.fact.acousticEvents.filter(
          ev =>
            ev.kind !== 'silence'
            && (ev.wordIds.some(id => wordIdSet.has(id)) || (ev.endUs > startUs && ev.startUs < endUs)),
        )
        groups.push({
          sentenceId,
          ttsSentenceId: null,
          speaker: sorted[0]?.speakerId || t('主讲人'),
          startUs,
          endUs,
          words: sorted,
          displayWords,
          acousticEvents,
          isTtsEditable: false,
          rawText: sorted.filter(w => !w.isPause).map(w => w.text).join(''),
        })
      }
      return groups.sort((a, b) => a.startUs - b.startUs)
    }

    // 2. Fallback to compiled subtitles
    if (this.compiled?.subtitles.length) {
      for (const cue of this.compiled.subtitles) {
        const words: StudioVerbatimWord[] = cue.words.map(w => ({
          wordId: w.wordId,
          sentenceId: cue.cueId,
          text: w.text,
          startUs: w.outputStartUs,
          endUs: w.outputEndUs,
          speakerId: cue.speakerId,
          isFiller: false,
          isRepetition: false,
          isPause: false,
        }))
        groups.push({
          sentenceId: cue.cueId,
          ttsSentenceId: null,
          speaker: cue.speakerId || t('字幕'),
          startUs: cue.outputStartUs,
          endUs: cue.outputEndUs,
          words,
          displayWords: words.map(w => ({ wordId: `d-${w.wordId}`, text: w.text, sourceWordIds: [w.wordId] })),
          acousticEvents: [],
          isTtsEditable: false,
          rawText: cue.text,
        })
      }
    }
    return groups
  }

  private renderWordsBody(): HTMLElement {
    const sentences = this.collectSentences()
    const removed = new Set(this.intent?.removedWordIds ?? [])
    const overlays = this.intent?.overlays ?? []

    if (sentences.length === 0) {
      return el(
        'div',
        { className: 'vs-pane-empty' },
        svgIcon('text', 22),
        el('p', { className: 'vs-empty' }, t('暂无双轨逐字稿。导入含人声素材后将自动生成可点删水词的逐字稿，或让 AI 导演生成分句声纹台词。')),
      )
    }

    const wrap = el('div', { className: 'vs-transcript-list' })
    sentences.forEach((sent, idx) => {
      const isCurrent = this.playheadUs >= sent.startUs && this.playheadUs <= sent.endUs
      const isEditing = this.editingSentenceId === sent.sentenceId
      const isSynth = this.synthesizingSentenceId === sent.sentenceId

      const sentCapsules = this.capsules.filter(
        cap =>
          cap.wordRange
          && sent.words.some(w => w.wordId === cap.wordRange?.startWordId || w.wordId === cap.wordRange?.endWordId),
      )

      const head = el(
        'div',
        { className: 'vs-sent-head' },
        ...sentCapsules.map(cap =>
          bindTooltip(
            el('span', { className: 'vs-inline-pin' }, circledNumber(cap.seqNo)),
            `${circledNumber(cap.seqNo)} ${cap.comment}`,
          ),
        ),
        el('span', { className: 'mono muted' }, String(idx + 1).padStart(2, '0')),
        el('span', { className: 'vs-spk-pill' }, sent.speaker),
        el('span', { className: 'mono muted' }, formatTimecodeUs(sent.startUs)),
        ...sent.acousticEvents.map(ev =>
          el(
            'span',
            { className: 'pill pill-accent vs-sent-event-pill', 'data-event-kind': ev.kind },
            eventLabel(ev.kind),
          ),
        ),
        isSynth ? el('span', { className: 'pill pill-accent vs-pulse' }, t('正在重算声纹本句…')) : null,
        sent.isTtsEditable && !isEditing && !isSynth
          ? el('span', { className: 'vs-sent-hint muted' }, t('双击改字重配'))
          : null,
      )

      const card = el(
        'div',
        {
          className: `vs-sent-card${isCurrent ? ' is-active' : ''}`,
          'data-sentence-id': sent.ttsSentenceId ?? sent.sentenceId,
        },
        head,
      )

      if (sent.isTtsEditable) {
        card.ondblclick = () => {
          this.editingSentenceId = sent.sentenceId
          this.render()
        }
      }

      if (isEditing) {
        const input = el('input', {
          type: 'text',
          className: 'vs-input vs-sent-edit-input',
          value: sent.rawText,
          'aria-label': t('修改本句台词并重算声纹'),
        })
        const commit = () => {
          const nextText = input.value.trim()
          this.editingSentenceId = null
          if (!nextText || nextText === sent.rawText) {
            this.render()
            return
          }
          this.synthesizingSentenceId = sent.sentenceId
          this.render()
          void this.callbacks
            .onResynthesizeTtsSentence(sent.ttsSentenceId ?? sent.sentenceId, nextText)
            .finally(() => {
              this.synthesizingSentenceId = null
              this.render()
            })
        }
        input.onkeydown = event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          } else if (event.key === 'Escape') {
            this.editingSentenceId = null
            this.render()
          }
        }
        input.onblur = () => {
          if (this.editingSentenceId === sent.sentenceId) {
            this.editingSentenceId = null
            this.render()
          }
        }
        card.append(
          el(
            'div',
            { className: 'vs-sent-edit-box' },
            input,
            el('span', { className: 'muted vs-sent-edit-tip' }, t('Enter 调宿主 TTS 重算本句并自动顺延锚定 B-Roll / 动效卡 · Esc 取消')),
          ),
        )
        queueMicrotask(() => input.focus())
      } else {
        const bodyLine = el('div', { className: 'vs-sent-words', 'data-track': 'verbatim' })
        for (const word of sent.words) {
          const isRemoved = removed.has(word.wordId)
          const anchoredOverlay = overlays.find(
            ov => ov.anchorStartWordId === word.wordId || ov.anchorEndWordId === word.wordId,
          )
          const isPlayheadWord = this.playheadUs >= word.startUs && this.playheadUs < word.endUs
          const durSec = Math.max(0.05, (word.endUs - word.startUs) / 1_000_000)

          const wordWrap = el('span', { className: 'vs-word-wrap' })
          const cls = [
            'vs-word',
            word.isFiller || word.isRepetition ? 'is-filler' : '',
            word.isPause ? 'is-pause mono' : '',
            isRemoved ? 'is-removed' : '',
            anchoredOverlay ? 'has-overlay' : '',
            isPlayheadWord ? 'is-now' : '',
          ]
            .filter(Boolean)
            .join(' ')

          const label = word.isPause ? t('[停顿 {{seconds}}s]', { seconds: durSec.toFixed(1) }) : word.text
          const btn = el(
            'button',
            {
              type: 'button',
              className: cls,
              'data-wid': word.wordId,
              'aria-pressed': isRemoved ? 'true' : 'false',
            },
            label,
          )
          btn.onclick = event => {
            event.stopPropagation()
            if (word.isFiller || word.isRepetition || word.isPause) {
              this.callbacks.onToggleWordRemoved(word.wordId)
            } else if (anchoredOverlay) {
              if (anchoredOverlay.motionCardId) {
                this.callbacks.onSelect({ kind: 'motionCard', cardId: anchoredOverlay.motionCardId, overlayId: anchoredOverlay.overlayId })
              }
              this.callbacks.onSeekUs(word.startUs)
            } else {
              this.callbacks.onSeekUs(word.startUs)
            }
          }
          btn.oncontextmenu = event => {
            event.preventDefault()
            event.stopPropagation()
            this.callbacks.onOpenContextMenu({
              domain: 'words',
              clientX: event.clientX,
              clientY: event.clientY,
              heading: t('选词 #{{wordId}} · {{timecode}}', { wordId: word.wordId, timecode: formatTimecodeUs(word.startUs) }),
              items: [
                {
                  id: 'toggle-remove',
                  label: isRemoved ? t('恢复此词进成片') : t('剔除此词（按词剪辑）'),
                  onSelect: () => this.callbacks.onToggleWordRemoved(word.wordId),
                },
                {
                  id: 'insert-motion',
                  label: t('锚定插入 HTML 动效卡'),
                  onSelect: () => this.callbacks.onInsertMotionAtWord(word.wordId, word.startUs),
                },
                {
                  id: 'capsule-word',
                  label: t('让 AI 围绕此处补空镜或改节奏…'),
                  kind: 'ai',
                  dividerBefore: true,
                  onSelect: () =>
                    this.callbacks.onAddWordCapsule(word.wordId, word.startUs, t('在「{{word}}」处补充画面或调整节奏', { word: word.text })),
                },
              ],
            })
          }
          wordWrap.append(btn)

          if (word.isPause && !isRemoved && durSec > 0.35) {
            const shrinkBtn = el('button', { type: 'button', className: 'vs-pause-shrink' }, t('缩至 0.25s'))
            shrinkBtn.onclick = event => {
              event.stopPropagation()
              this.callbacks.onShrinkPauseWord(word.wordId, 250_000)
            }
            wordWrap.append(shrinkBtn)
          }
          bodyLine.append(wordWrap)
        }
        card.append(bodyLine)

        const activeDisplayWords = sent.displayWords.filter(
          dw => dw.sourceWordIds.length === 0 || dw.sourceWordIds.some(wid => !removed.has(wid)),
        )
        if (activeDisplayWords.length > 0) {
          const displayText = activeDisplayWords.map(dw => dw.text).join('')
          card.append(
            el(
              'div',
              { className: 'vs-sent-display', 'data-track': 'display' },
              el('span', { className: 'vs-sent-display-label muted' }, t('展示词')),
              el('span', { className: 'vs-sent-display-text' }, displayText),
            ),
          )
        }
      }

      wrap.append(card)
    })
    return wrap
  }

  private renderHighlightsBody(): HTMLElement {
    const events = this.collectAcousticEvents()
    if (events.length === 0) {
      return el(
        'div',
        { className: 'vs-pane-empty' },
        svgIcon('sparkles', 22),
        el('p', { className: 'vs-empty' }, t('尚未检测到尖叫、笑声、掌声等情绪高光事件。导入录播素材后自动提取多模态信号。')),
      )
    }
    const wrap = el('div', { className: 'vs-hl-list' })
    for (const ev of events) {
      const enabled = this.enabledHighlightIds.has(ev.id)
      const label = eventLabel(ev.kind)
      const sw = el(
        'button',
        {
          type: 'button',
          role: 'switch',
          className: `vs-switch${enabled ? ' is-on' : ''}`,
          'aria-checked': enabled ? 'true' : 'false',
          'aria-label': t('开关高光 {{label}}', { label }),
        },
        el('span', { className: 'vs-switch-knob' }),
      )
      sw.onclick = event => {
        event.stopPropagation()
        if (enabled) this.enabledHighlightIds.delete(ev.id)
        else this.enabledHighlightIds.add(ev.id)
        for (const wid of ev.wordIds) {
          this.callbacks.onToggleWordRemoved(wid)
        }
        this.render()
      }

      const row = el(
        'div',
        { className: `vs-hl-row${enabled ? '' : ' is-off'}`, role: 'button', tabIndex: 0 },
        sw,
        el(
          'div',
          { className: 'vs-hl-main' },
          el(
            'div',
            { className: 'vs-hl-top' },
            el('span', { className: 'vs-hl-title' }, label),
            el('span', { className: 'pill pill-accent mono' }, t('{{score}} 分', { score: Math.round(ev.confidence * 100) })),
          ),
          el('span', { className: 'muted mono' }, `${formatTimecodeUs(ev.startUs)} – ${formatTimecodeUs(ev.endUs)}`),
        ),
        el('span', { className: 'mono muted' }, formatDurationShortUs(ev.endUs - ev.startUs)),
      )
      row.onclick = () => this.callbacks.onSeekUs(ev.startUs)
      wrap.append(row)
    }
    return wrap
  }

  private renderBoardBody(): HTMLElement {
    const clips = this.intent?.clips ?? []
    const activeJobs = this.jobs.filter(j => j.status === 'running' || j.status === 'queued')
    const charSubject = this.boundSubjects.find(s => s.kind === 'char')

    if (clips.length === 0 && activeJobs.length === 0) {
      return el(
        'div',
        { className: 'vs-pane-empty' },
        svgIcon('board', 22),
        el('p', { className: 'vs-empty' }, t('故事板暂无分镜卡片。拖入素材或让 AI 导演生成镜头规划后，将在此展示正常镜、AI 生成中卡与待补画面槽。')),
      )
    }

    const grid = el('div', { className: 'vs-board-grid' })

    // 1. Live async generating job cards from list_jobs
    for (const job of activeJobs) {
      const pct = Math.max(4, Math.min(99, Math.round(job.progressPct)))
      const fill = el('span', { className: 'vs-progress-fill' })
      fill.style.width = `${pct}%`

      const cancelBtn = el('button', { type: 'button', className: 'btn btn-sm btn-danger' }, t('取消退回待补槽'))
      cancelBtn.onclick = event => {
        event.stopPropagation()
        this.callbacks.onCancelJob(job.jobId)
      }

      const card = el(
        'div',
        { className: 'vs-board-card is-generating' },
        el(
          'div',
          { className: 'vs-board-thumb vs-shimmer' },
          el('span', { className: 'vs-board-gen-label vs-pulse' }, t('后台处理中 · {{pct}}%', { pct })),
          el('div', { className: 'vs-progress-track vs-board-bar' }, fill),
        ),
        el(
          'div',
          { className: 'vs-board-foot' },
          el('span', { className: 'vs-board-name' }, job.stageText || job.kind),
          cancelBtn,
        ),
      )
      card.oncontextmenu = event => {
        event.preventDefault()
        this.callbacks.onOpenContextMenu({
          domain: 'boardGen',
          clientX: event.clientX,
          clientY: event.clientY,
          heading: t('异步任务 · {{kind}}', { kind: job.kind }),
          items: [
            {
              id: 'cancel-job',
              label: t('取消任务并退回待补画面槽'),
              kind: 'danger',
              onSelect: () => this.callbacks.onCancelJob(job.jobId),
            },
          ],
        })
      }
      grid.append(card)
    }

    // 2. Clips (ready / generating / placeholder)
    clips.forEach((clip, idx) => {
      const seg = this.compiled?.videoSegments.find(s => s.clipId === clip.clipId)
      const startUs = seg?.outputStartUs ?? 0
      const durUs = Math.max(0, clip.sourceEndUs - clip.sourceStartUs)
      const asset = this.assets.find(a => a.assetId === clip.assetId)

      if (clip.status === 'placeholder') {
        const card = el(
          'div',
          { className: 'vs-board-card is-slot', role: 'button', tabIndex: 0 },
          el(
            'div',
            { className: 'vs-board-thumb is-slot' },
            svgIcon('plus', 18),
            el('span', { className: 'vs-board-slot-label' }, t('待补画面槽 ({{duration}})', { duration: formatDurationShortUs(durUs) })),
          ),
          el(
            'div',
            { className: 'vs-board-foot' },
            el('span', { className: 'mono muted' }, `S${String(idx + 1).padStart(2, '0')} · ${formatTimecodeUs(startUs)}`),
            el('span', { className: 'pill pill-accent' }, t('点击补画面')),
          ),
        )
        card.onclick = () => this.callbacks.onFillPlaceholderSlot(clip.clipId, 'ai_capsule')
        card.oncontextmenu = event => {
          event.preventDefault()
          this.callbacks.onOpenContextMenu({
            domain: 'boardSlot',
            clientX: event.clientX,
            clientY: event.clientY,
            heading: t('待补画面槽 S{{index}}', { index: String(idx + 1).padStart(2, '0') }),
            items: [
              { id: 'slot-pool', label: t('从素材池匹配镜头'), onSelect: () => this.callbacks.onFillPlaceholderSlot(clip.clipId, 'pool') },
              { id: 'slot-motion', label: t('插入 HTML 代码动效卡'), onSelect: () => this.callbacks.onFillPlaceholderSlot(clip.clipId, 'motion') },
              { id: 'slot-ai', label: t('攒 AI 生成空镜胶囊'), kind: 'ai', onSelect: () => this.callbacks.onFillPlaceholderSlot(clip.clipId, 'ai_capsule') },
            ],
          })
        }
        grid.append(card)
        return
      }

      const card = el(
        'div',
        { className: 'vs-board-card', role: 'button', tabIndex: 0 },
        el(
          'div',
          { className: 'vs-board-thumb' },
          svgIcon('film', 24),
          charSubject ? el('span', { className: 'vs-board-ref-badge' }, t('{{name}} · 一致性参考', { name: charSubject.name })) : null,
        ),
        el(
          'div',
          { className: 'vs-board-foot' },
          el('span', { className: 'vs-board-name' }, asset ? asset.assetId.slice(0, 12) : clip.clipId),
          el('span', { className: 'mono muted' }, formatDurationShortUs(durUs)),
        ),
      )
      card.onclick = () => {
        this.callbacks.onSelect({ kind: 'clip', clipId: clip.clipId })
        this.callbacks.onSeekUs(startUs)
      }
      card.oncontextmenu = event => {
        event.preventDefault()
        this.callbacks.onOpenContextMenu({
          domain: 'board',
          clientX: event.clientX,
          clientY: event.clientY,
          heading: t('镜头 S{{index}}', { index: String(idx + 1).padStart(2, '0') }),
          items: [
            { id: 'board-inspect', label: t('在右侧检查器调色/运镜'), onSelect: () => this.callbacks.onSelect({ kind: 'clip', clipId: clip.clipId }) },
            { id: 'board-seek', label: t('定位播放头到此镜起点'), onSelect: () => this.callbacks.onSeekUs(startUs) },
            { id: 'board-ai', label: t('让 AI 替换或重拍此镜头…'), kind: 'ai', dividerBefore: true, onSelect: () => this.callbacks.onFillPlaceholderSlot(clip.clipId, 'ai_capsule') },
          ],
        })
      }
      grid.append(card)
    })

    return grid
  }

  render(): void {
    const events = this.collectAcousticEvents()
    const isBoard = this.paneMode === 'board'
    const title = isBoard ? t('故事板') : this.subTab === 'highlights' ? t('高光开关') : t('双轨逐字稿')
    const sum = isBoard
      ? t('{{count}} 镜', { count: this.intent?.clips.length ?? 0 })
      : this.subTab === 'highlights'
        ? t('{{count}} 处事件', { count: events.length })
        : `${this.compiled ? formatDurationShortUs(this.compiled.totalDurationUs) : '0.0s'}`

    let subTabEl: HTMLElement | null = null
    if (!isBoard) {
      const wordsBtn = el(
        'button',
        { type: 'button', role: 'tab', className: 'vs-seg-tab', 'aria-selected': this.subTab === 'words' ? 'true' : 'false' },
        t('逐字稿'),
      )
      wordsBtn.onclick = () => {
        this.subTab = 'words'
        this.render()
      }
      const hlBtn = el(
        'button',
        { type: 'button', role: 'tab', className: 'vs-seg-tab', 'aria-selected': this.subTab === 'highlights' ? 'true' : 'false' },
        events.length ? t('高光 ({{count}})', { count: events.length }) : t('高光'),
      )
      hlBtn.onclick = () => {
        this.subTab = 'highlights'
        this.render()
      }
      subTabEl = el('div', { className: 'vs-seg-tabs', role: 'tablist', 'aria-label': t('逐字稿与高光切换') }, wordsBtn, hlBtn)
    }

    const body = isBoard
      ? this.renderBoardBody()
      : this.subTab === 'highlights'
        ? this.renderHighlightsBody()
        : this.renderWordsBody()

    this.root.replaceChildren(
      el(
        'div',
        { className: 'vs-pane-card' },
        el(
          'div',
          { className: 'vs-pane-head' },
          el('span', { className: 'vs-pane-title' }, title),
          el('span', { className: 'vs-pane-sum mono muted' }, sum),
          subTabEl,
        ),
        el('div', { className: 'vs-pane-scroll' }, body),
      ),
    )
  }
}
