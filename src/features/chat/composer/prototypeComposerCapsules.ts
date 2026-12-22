// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { locationLabel, replayDelivery } from '../attachments/deliveryPlayback'
import { openSceneReference } from '../attachments/sceneReference'
import { openStoredMediaLocation } from '../attachments/storedMediaDelivery'
import { parseAstraTurnOptions } from '@shared/providers/openaiAstra'
import { isChatWebReferenceSource, type ChatReferenceSource } from '@shared/chat/chatReferenceSource'
import { resolveSafeChatImagePreview } from '../attachments/chatImagePreview'
import type { ImageAnnotationTool } from '../attachments/imageAnnotationOps'
import { chatQuoteSourceLabel } from '../message-list/messageQuotePresentation'
import { imagePinOwner } from '../attachments/imagePinQuotes'
import { editRevisionNoteText, isEditRevisionNoteQuote } from '../activity/chatTurnWriteEffects'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'
import type { PrototypeComposerCapsuleRow, PrototypeComposerCapsules, PrototypeComposerClick } from './prototypeComposerTypes'
import {
  copyComposerItemsToClipboard,
  moveArrayItem,
  saveComposerItemsToDisk,
  type ComposerActionableItem,
} from './composerAttachmentOperations'
import {
  decodePastedTextAttachment,
  isPastedTextAttachment,
  summarizePastedText,
} from './composerPastedText'
import type {
  ComposerClusterGroupView,
  ComposerClusterItemView,
  ComposerClusterKind,
} from './ComposerClusteredStrip'
import type {
  ComposerContextMenuAction,
  ComposerContextMenuState,
} from './ComposerAttachmentContextMenu'
import { usePrototypeText } from '@/i18n/usePrototypeText'

/** §V1 图片编辑器的两个入口回调；没挂的地方（测试 / 旧宿主）钮就不出。 */
export interface PrototypeComposerImageEditing {
  open: (attachmentId: string, initialTool?: ImageAnnotationTool) => void
  annotated: (attachmentId: string) => boolean
}

export interface PrototypeComposerCapsuleCallbacks {
  onPreviewAttachment?: (attachmentId: string) => void
  onPreviewQuote?: (quoteId: string) => void
  onWillOpenList?: () => void
}

export interface PrototypeComposerCapsulesExtended extends PrototypeComposerCapsules {
  readonly clusters: readonly ComposerClusterGroupView[]
  readonly contextMenu: ComposerContextMenuState | null
  readonly closeContextMenu: () => void
  readonly handleReorderClusterItems: (clusterKind: ComposerClusterKind, orderedIds: readonly string[]) => void
  readonly handleReorderClusters: (orderedKinds: readonly ComposerClusterKind[]) => void
  readonly handleOpenStripContextMenu: (input: {
    readonly clientX: number
    readonly clientY: number
    readonly openedByKeyboard?: boolean
    readonly restoreFocusTo?: HTMLElement | null
    readonly target:
      | { readonly kind: 'item'; readonly clusterKind: ComposerClusterKind; readonly itemId: string }
      | { readonly kind: 'cluster'; readonly clusterKind: ComposerClusterKind }
  }) => void
}

const ICON: Record<ComposerClusterKind, readonly [string, string]> = {
  anno: ['M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z', 'm15 5 4 4'],
  // W18 改动说明：回拨箭头，和批注的铅笔、选区的双框分开
  rev: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11'],
  drop: ['m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48', ''],
  img: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'm3 16 5-5 4 4 3-3 6 6M9 9h.01'],
  paste: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M8 13h8M8 17h5'],
  sel: ['M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'],
}

const DEFAULT_CLUSTER_ORDER: readonly ComposerClusterKind[] = ['anno', 'rev', 'img', 'drop', 'paste', 'sel']

interface InternalEntry {
  id: string
  kind: ComposerClusterKind
  name?: string
  source?: ChatReferenceSource
  sourceMessageId?: string
  storedMedia?: import('@shared/chat/chatAttachmentSource').ChatMediaLocation
  host?: string
  actionable?: ComposerActionableItem
  canPreview: boolean
  previewUrl?: string
  annotated?: boolean
  pastedTitle?: string
  pastedLineCount?: number
  subtitle?: string
  onPrimaryClick?: PrototypeComposerClick
  onEdit?: PrototypeComposerClick
  onExpandToTextarea?: PrototypeComposerClick
  onOpenSourceOnly?: () => void
  remove: () => void
  row: PrototypeComposerCapsuleRow
}

function formatCompactBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  const mib = bytes / (1024 * 1024)
  return `${mib >= 10 ? Math.round(mib) : mib.toFixed(1)} MB`
}

function fileExtensionBadge(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot >= name.length - 1) return ''
  const ext = name.slice(dot + 1).trim().toUpperCase()
  return ext.length <= 8 && /^[A-Z0-9+-]+$/u.test(ext) ? ext : ''
}

/** Direct port of hbs-caps.js + dual-mode clustered trays, drag-reorder and context menu actions. */
export function usePrototypeComposerCapsules(
  draft: PrototypeComposerDraft,
  onOpenSource: (source: ChatReferenceSource) => void,
  editing?: PrototypeComposerImageEditing,
  callbacks?: PrototypeComposerCapsuleCallbacks,
): PrototypeComposerCapsulesExtended {
  const uiText = usePrototypeText()
  const [open, setOpen] = useState<ComposerClusterKind | null>(null)
  const [contextMenu, setContextMenu] = useState<ComposerContextMenuState | null>(null)
  const [clusterOrder, setClusterOrder] = useState<readonly ComposerClusterKind[]>(DEFAULT_CLUSTER_ORDER)

  const close = useCallback(() => {
    setOpen(null)
    setContextMenu(null)
  }, [])
  const closeContextMenu = useCallback(() => setContextMenu(null), [])

  useEffect(() => {
    setOpen(null)
    setContextMenu(null)
  }, [draft.visible, draft.sessionId, draft.reviewDisabledReason])

  const quoteIds = new Set(draft.quotes.flatMap((quote) => quote.annotation ? [quote.annotation.id] : []))
  const files = draft.attachments.filter((attachment) => !attachment.annotationIds?.some((id) => quoteIds.has(id)))

  const editImage = (id: string): PrototypeComposerClick | undefined => editing
    ? (event) => { event.stopPropagation(); setOpen(null); setContextMenu(null); editing.open(id) }
    : undefined
  const previewAttachment = (id: string): PrototypeComposerClick | undefined => callbacks?.onPreviewAttachment
    ? (event) => { event.stopPropagation(); setOpen(null); setContextMenu(null); callbacks.onPreviewAttachment!(id) }
    : undefined
  const previewQuote = (id: string): PrototypeComposerClick | undefined => callbacks?.onPreviewQuote
    ? (event) => { event.stopPropagation(); setOpen(null); setContextMenu(null); callbacks.onPreviewQuote!(id) }
    : undefined

  const entries: InternalEntry[] = files.map((attachment, index) => {
    const image = attachment.type === 'image'
    const pasted = !image && isPastedTextAttachment(attachment)
    const kind: ComposerClusterKind = image ? 'img' : pasted ? 'paste' : 'drop'
    const hasSource = Boolean(attachment.source)
    const openSourceOnly = () => {
      if (attachment.source) {
        setOpen(null)
        setContextMenu(null)
        onOpenSource(attachment.source)
      }
    }
    const openSource: PrototypeComposerClick = (event) => {
      event.stopPropagation()
      setOpen(null)
      setContextMenu(null)
      if (attachment.source) onOpenSource(attachment.source)
      else callbacks?.onPreviewAttachment?.(attachment.id)
    }
    const preview = previewAttachment(attachment.id)
    const annotated = image && Boolean(editing?.annotated(attachment.id))
    const canPreview = Boolean(preview && (attachment.content !== undefined || attachment.storedFile || attachment.preview))
    const pastedSummary = pasted ? summarizePastedText(decodePastedTextAttachment(attachment) ?? attachment.name) : null
    const expandToTextarea: PrototypeComposerClick | undefined = pasted
      ? (event) => {
          event.stopPropagation()
          setOpen(null)
          setContextMenu(null)
          draft.expandPastedTextAttachment(attachment.id)
        }
      : undefined
    const sizeText = formatCompactBytes(attachment.size)
    const extBadge = !image && !pasted ? fileExtensionBadge(attachment.name) : ''
    const mimeLower = (attachment.mimeType ?? '').trim().toLowerCase()
    const mediaKindBadge = !image && !pasted
      ? (mimeLower.startsWith('video/') || /\.(?:mp4|webm|mov|qt|m4v|mkv|ogv|avi|wmv|flv|mpg|mpeg|3gp|3g2|asf|rm|rmvb|m2ts|vob)$/iu.test(attachment.name)
          ? uiText('视频')
          : mimeLower.startsWith('audio/') || /\.(?:mp3|wav|m4a|aac|ogg|oga|flac|opus|weba|aif|aiff|caf|wma|amr|ape|mka|ra)$/iu.test(attachment.name)
            ? uiText('音频')
            : '')
      : ''
    const reviewLabel = draft.astraMediaId === attachment.id
      ? (draft.astra?.media?.kind === 'audio' ? uiText('整段音频复核') : uiText('片段复核'))
      : undefined
    const brickSubtitle = !image && !pasted
      ? [mediaKindBadge, extBadge || (!mediaKindBadge ? uiText('文件') : ''), sizeText].filter(Boolean).join(' · ')
      : sizeText
    const commentText = attachment.content === undefined && !attachment.storedFile
      ? uiText('附件内容不可用，请重新添加')
      : pasted && pastedSummary
        ? [uiText('{{count}} 行', { count: pastedSummary.lineCount }), sizeText].filter(Boolean).join(' · ')
        : sizeText + (annotated ? ` · ${uiText('已标注')}` : '')
    const previewUrl = image ? resolveSafeChatImagePreview(attachment) : undefined
    const imageError = draft.invalidImage?.id === attachment.id ? draft.invalidImage.message : undefined

    return {
      id: attachment.id,
      kind,
      name: pastedSummary ? pastedSummary.title : attachment.name,
      source: attachment.source,
      actionable: { kind: 'attachment', attachment },
      canPreview,
      previewUrl,
      annotated,
      pastedTitle: pastedSummary?.title,
      pastedLineCount: pastedSummary?.lineCount,
      subtitle: imageError || reviewLabel || brickSubtitle || undefined,
      onPrimaryClick: canPreview ? preview : (hasSource ? openSource : undefined),
      onEdit: image ? editImage(attachment.id) : (hasSource ? openSource : undefined),
      onExpandToTextarea: expandToTextarea,
      onOpenSourceOnly: hasSource ? openSourceOnly : undefined,
      remove: () => draft.removeAttachment(attachment.id),
      row: {
        id: attachment.id,
        no: index + 1,
        quote: pastedSummary ? pastedSummary.title : attachment.name,
        comment: imageError || reviewLabel || commentText,
        isImage: image,
        notImage: !image,
        previewUrl,
        hasFileIco: !image,
        fpath: !image ? attachment.name : undefined,
        expandTextOn: pasted,
        expandText: expandToTextarea,
        hasAtts: false,
        atts: [],
        hasAttMore: false,
        attMore: '',
        hasLog: false,
        log: [],
        previewOn: canPreview,
        preview: canPreview ? preview : (hasSource ? openSource : undefined),
        editOn: image ? Boolean(editing) : hasSource,
        editIcon: image ? 'pencil' : 'open',
        editLabel: image ? uiText('编辑') : uiText('在侧面板中打开'),
        open: openSource,
        edit: (image && editImage(attachment.id)) || openSource,
        del: () => draft.removeAttachment(attachment.id),
      },
    }
  })

  for (const quote of draft.quotes) {
    if (isEditRevisionNoteQuote(quote)) {
      entries.push({
        id: quote.id,
        kind: 'rev',
        name: uiText('改动说明'),
        actionable: { kind: 'quote', quote },
        canPreview: false,
        remove: () => draft.removeQuote(quote.id),
        row: {
          id: quote.id,
          no: 1,
          quote: uiText('改动说明'),
          comment: uiText('发送后和消息一起发给模型；已经改过的文件不会自动改回去'),
          isImage: false,
          notImage: true,
          hasFileIco: false,
          hasAtts: false,
          atts: [],
          hasAttMore: false,
          attMore: '',
          hasLog: true,
          log: editRevisionNoteText(quote).split('\n').map((x) => ({ x, ws: 'pre-wrap' as const })),
          openOn: false,
          previewOn: false,
          editOn: false,
          open: () => {},
          edit: () => {},
          del: () => draft.removeQuote(quote.id),
        },
      })
      continue
    }
    const associated = draft.attachments.filter((attachment) => quote.annotation?.id && attachment.annotationIds?.includes(quote.annotation.id))
    const source = quote.source
    const file = source && !isChatWebReferenceSource(source) ? source.relativePath : undefined
    const media = source && !isChatWebReferenceSource(source) ? source.media : quote.media
    const scene = source && !isChatWebReferenceSource(source) && source.scene
    const pinOwner = imagePinOwner(quote.annotation?.id)
    const editPin = pinOwner ? editImage(pinOwner) : undefined
    const canJumpSource = Boolean(source || quote.sourceMessageId)
    const openSourceOnly = () => {
      setOpen(null)
      setContextMenu(null)
      if (scene && source && !isChatWebReferenceSource(source) && openSceneReference(source, { sessionId: draft.sessionId, scope: draft.draftScope })) return
      if (media && source && !isChatWebReferenceSource(source)) {
        void replayDelivery(source, media, draft.sessionId).then(valid => {
          if (!valid) draft.addToast({ type: 'warning', message: uiText('预览已失效。请重新打开文件核对当前版本。') })
        })
      } else if (quote.media && quote.sourceMessageId && draft.sessionId) {
        openStoredMediaLocation(draft.sessionId, quote.sourceMessageId, quote.sourceLabel ?? '', quote.media, draft.draftScope)
      } else if (source) onOpenSource(source)
      else if (quote.sourceMessageId) {
        document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(quote.sourceMessageId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    }
    const openSource: PrototypeComposerClick = (event) => {
      event.stopPropagation()
      openSourceOnly()
    }
    const rowPreview = media || scene ? openSource : editPin ?? previewQuote(quote.id) ?? (canJumpSource ? openSource : undefined)
    const kind: ComposerClusterKind = quote.annotation ? 'anno' : 'sel'
    const hostLabel = chatQuoteSourceLabel(quote) || uiText('本会话')
    const selectionLineRange = source && !isChatWebReferenceSource(source) && source.startLine
      ? (source.endLine && source.endLine !== source.startLine ? `L${source.startLine}–${source.endLine}` : `L${source.startLine}`)
      : undefined
    const selectionSubtitle = selectionLineRange
      || uiText('来自{{source}}', { source: quote.sourceLabel || uiText('本会话') })
    entries.push({
      id: quote.id,
      kind,
      name: scene ? quote.text : media ? locationLabel(media) : file || quote.sourceLabel || quote.text.replace(/\s+/gu, ' ').trim().slice(0, 28) || uiText('选区'),
      subtitle: media ? uiText('仅定位，不附加原片 · {{file}}', { file: file || quote.sourceLabel || '' }) : kind === 'sel' ? selectionSubtitle : undefined,
      source,
      sourceMessageId: quote.sourceMessageId,
      storedMedia: quote.media,
      host: hostLabel,
      actionable: { kind: 'quote', quote },
      canPreview: Boolean(rowPreview),
      onPrimaryClick: rowPreview,
      onEdit: editPin ?? (canJumpSource ? openSource : undefined),
      onOpenSourceOnly: canJumpSource ? openSourceOnly : undefined,
      remove: () => draft.removeQuote(quote.id),
      row: {
        id: quote.id,
        no: 1,
        quote: quote.text,
        comment: quote.annotation?.note || (!source ? uiText('来自{{source}}', { source: quote.sourceLabel || uiText('本会话') }) : ''),
        isImage: false,
        notImage: true,
        hasFileIco: Boolean(file),
        fpath: file,
        hasAtts: associated.length > 0,
        atts: associated.slice(0, 3).map((attachment) => ({
          id: attachment.id,
          name: attachment.name,
          isImg: attachment.type === 'image',
          isFile: attachment.type !== 'image',
          previewUrl: resolveSafeChatImagePreview(attachment),
          open: previewAttachment(attachment.id),
          remove: () => draft.removeAnnotationAttachment(quote.id, attachment.id),
        })),
        hasAttMore: associated.length > 3,
        attMore: associated.length > 3 ? `+${associated.length - 3}` : '',
        hasLog: false,
        log: [],
        previewOn: Boolean(!editPin && callbacks?.onPreviewQuote),
        preview: rowPreview,
        editOn: Boolean(editPin || canJumpSource),
        editIcon: editPin ? 'pencil' : 'open',
        editLabel: editPin ? uiText('编辑') : uiText('定位来源'),
        open: editPin ?? openSource,
        edit: editPin ?? openSource,
        del: () => draft.removeQuote(quote.id),
      },
    })
  }

  const handleReorderClusterItems = useCallback((clusterKind: ComposerClusterKind, orderedIds: readonly string[]) => {
    if (clusterKind === 'img' || clusterKind === 'drop' || clusterKind === 'paste') {
      draft.reorderAttachments(orderedIds)
    } else if (clusterKind === 'sel' || clusterKind === 'anno') {
      draft.reorderQuotes(orderedIds)
    }
  }, [draft])

  const handleReorderClusters = useCallback((orderedKinds: readonly ComposerClusterKind[]) => {
    setClusterOrder((previous) => {
      const seen = new Set(orderedKinds)
      const rest = previous.filter((kind) => !seen.has(kind))
      return [...orderedKinds, ...rest]
    })
    const attachmentKinds = orderedKinds.filter(
      (kind): kind is 'img' | 'drop' | 'paste' => kind === 'img' || kind === 'drop' || kind === 'paste',
    )
    if (attachmentKinds.length > 1) {
      draft.reorderAttachmentsByClusters(attachmentKinds)
    }
  }, [draft])

  const rawGroupSpecs = ([
    { key: 'anno', one: '1 条批注', count: '{{count}} 条批注', remove: '移除批注', copyAll: '复制全部批注', title: '批注' },
    { key: 'rev', one: '改动说明', count: '{{count}} 份改动说明', remove: '移除改动说明', copyAll: '复制改动说明', title: '改动说明 · 发给模型，让它先把文件改回去' },
    { key: 'drop', one: '1 个文件', count: '{{count}} 个文件', remove: '移除文件', copyAll: '复制全部文件', title: '文件 · 拖入或添加到会话' },
    { key: 'img', one: '1 张图片', count: '{{count}} 张图片', remove: '移除图片', copyAll: '复制全部图片', title: '图片 · 截图与粘贴' },
    { key: 'paste', one: '1 段粘贴文本', count: '{{count}} 段粘贴文本', remove: '移除粘贴文本', copyAll: '复制全部粘贴文本', title: '粘贴文本 · 长文本卡片' },
    { key: 'sel', one: '1 个选区', count: '{{count}} 个选区', remove: '移除选区', copyAll: '复制全部选区', title: '选区 · 代码、页面元素与会话引用' },
  ] as const)

  const orderRank = useMemo(() => {
    const map = new Map<ComposerClusterKind, number>()
    clusterOrder.forEach((kind, idx) => map.set(kind, idx))
    return map
  }, [clusterOrder])

  const groups = rawGroupSpecs
    .map((group) => ({
      ...group,
      title: uiText(group.title),
      entries: entries.filter((entry) => entry.kind === group.key),
    }))
    .filter((group) => group.entries.length > 0)
    .sort((a, b) => (orderRank.get(a.key) ?? 99) - (orderRank.get(b.key) ?? 99))

  const toggleGroup = useCallback((next: ComposerClusterKind | null) => {
    if (next) callbacks?.onWillOpenList?.()
    setContextMenu(null)
    setOpen(next)
  }, [callbacks])

  const copyEntries = useCallback((selected: readonly InternalEntry[]) => {
    const actionable = selected.map((entry) => entry.actionable).filter((item): item is ComposerActionableItem => Boolean(item))
    void copyComposerItemsToClipboard(actionable, { addToast: draft.addToast, uiText })
  }, [draft.addToast, uiText])

  const saveEntries = useCallback((selected: readonly InternalEntry[]) => {
    const actionable = selected.map((entry) => entry.actionable).filter((item): item is ComposerActionableItem => Boolean(item))
    void saveComposerItemsToDisk(actionable, { addToast: draft.addToast, uiText })
  }, [draft.addToast, uiText])

  const openItemContextMenu = useCallback((
    entry: InternalEntry,
    groupEntries: readonly InternalEntry[],
    clientX: number,
    clientY: number,
    openedByKeyboard?: boolean,
    restoreFocusTo?: HTMLElement | null,
  ) => {
    const idx = groupEntries.findIndex((candidate) => candidate.id === entry.id)
    const canReorder = (entry.kind === 'img' || entry.kind === 'drop' || entry.kind === 'paste' || entry.kind === 'sel') && groupEntries.length > 1
    const orderedIds = groupEntries.map((candidate) => candidate.id)
    const actions: ComposerContextMenuAction[] = []

    if (entry.canPreview && entry.onPrimaryClick) {
      actions.push({
        kind: 'item',
        id: 'preview',
        label: uiText('预览'),
        icon: 'preview',
        opensOverlay: true,
        onSelect: () => entry.onPrimaryClick?.({ stopPropagation: () => {} } as ReactMouseEvent<HTMLElement>),
      })
    }
    if (draft.astraEnabled && entry.kind === 'drop' && entry.actionable?.kind === 'attachment') {
      const { name, id } = entry.actionable.attachment
      const index = draft.attachments.findIndex(file => file.id === id)
      const active = draft.astraMediaId === id ? draft.astra?.media : undefined
      if (active) {
        actions.push({ kind: 'item', id: 'stop-review', label: uiText('取消复核'),
          onSelect: () => draft.updateAstra({ media: undefined }) })
      }
      const video = /\.(mp4|m4v|mov|webm|mkv|avi|mpeg|mpg)$/iu.test(name)
      const audio = /\.(mp3|wav|m4a|flac|ogg|aac)$/iu.test(name)
      if ((video || audio) && draft.reviewDisabledReason) {
        actions.push({ kind: 'item', id: 'review-disabled', label: draft.reviewDisabledReason,
          disabled: true, onSelect: () => {} })
      } else if (video) {
        for (const kind of ['video', 'transcript'] as const) {
          const parse = (value: string) => {
            const parts = value.split(/[,，;；\n]+/u).map(part => part.trim()).filter(Boolean)
            const selection = kind === 'transcript' ? { keywords: parts } : {
              intervals: parts.map(part => {
                const match = /^(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)$/u.exec(part)
                return { start: Number(match?.[1]), end: Number(match?.[2]) }
              }),
            }
            return parseAstraTurnOptions({ media: { kind, index, name, ...selection } })?.media
          }
          const initial = active?.kind !== kind ? '' : active.kind === 'transcript'
            ? active.keywords.join(', ') : active.intervals.map(range => range.start + '-' + range.end).join(', ')
          actions.push({
            kind: 'item', id: 'review-' + kind, icon: kind === 'video' ? 'preview' : 'list',
            label: kind === 'video' ? uiText('按时间段复核') : uiText('按转写关键词复核'),
            input: {
              initial, valid: value => Boolean(parse(value)),
              placeholder: kind === 'video' ? uiText('秒，如 0-5.5, 10-18') : uiText('如 开场, 产品展示'),
              hint: kind === 'video' ? uiText('下一轮仅向 OpenAI 回传所选区间内请求的画面和声音，不调用其他工具。')
                : uiText('本地转写后，向 OpenAI 回传匹配任一关键词的片段画面和声音，不调用其他工具。'),
            },
            onSelect: value => draft.updateAstra({ media: parse(value) }),
          })
        }
      } else if (!active && audio) {
        actions.push({ kind: 'item', id: 'review-audio', icon: 'preview',
          label: uiText('下轮由 OpenAI 复核整段音频'),
          onSelect: () => draft.updateAstra({ media: { kind: 'audio', name, index } }) })
      }
    }
    if (entry.kind === 'img' && editing) {
      actions.push({
        kind: 'item',
        id: 'annotate',
        label: uiText('标注'),
        icon: 'edit',
        opensOverlay: true,
        onSelect: () => {
          setOpen(null)
          editing.open(entry.id)
        },
      })
    }
    if (entry.kind === 'paste' && entry.onExpandToTextarea) {
      actions.push({
        kind: 'item',
        id: 'expand-text',
        label: uiText('在文本框中显示'),
        icon: 'expand-text',
        onSelect: () => entry.onExpandToTextarea?.({ stopPropagation: () => {} } as ReactMouseEvent<HTMLElement>),
      })
    }
    if (entry.onOpenSourceOnly) {
      actions.push({
        kind: 'item',
        id: 'open-source',
        label: entry.kind === 'sel' || entry.kind === 'anno' ? uiText('定位来源') : uiText('在侧面板中打开'),
        icon: 'open-panel',
        onSelect: () => entry.onOpenSourceOnly?.(),
      })
    }
    if (actions.length > 0) {
      actions.push({ kind: 'separator', id: 'sep-view' })
    }
    if (entry.actionable) {
      actions.push(
        {
          kind: 'item',
          id: 'copy',
          label: uiText('复制'),
          icon: 'copy',
          onSelect: () => copyEntries([entry]),
        },
        {
          kind: 'item',
          id: 'save',
          label: uiText('另存为…'),
          icon: 'save',
          onSelect: () => saveEntries([entry]),
        },
      )
    }
    if (canReorder && idx >= 0) {
      actions.push({ kind: 'separator', id: 'sep-order' })
      actions.push(
        {
          kind: 'item',
          id: 'move-prev',
          label: uiText('前移一位'),
          icon: 'move-prev',
          disabled: idx === 0,
          onSelect: () => handleReorderClusterItems(entry.kind, moveArrayItem(orderedIds, idx, idx - 1)),
        },
        {
          kind: 'item',
          id: 'move-next',
          label: uiText('后移一位'),
          icon: 'move-next',
          disabled: idx === groupEntries.length - 1,
          onSelect: () => handleReorderClusterItems(entry.kind, moveArrayItem(orderedIds, idx, idx + 1)),
        },
      )
      if (groupEntries.length > 2) {
        actions.push(
          {
            kind: 'item',
            id: 'move-first',
            label: uiText('移到最前'),
            icon: 'move-first',
            disabled: idx === 0,
            onSelect: () => handleReorderClusterItems(entry.kind, moveArrayItem(orderedIds, idx, 0)),
          },
          {
            kind: 'item',
            id: 'move-last',
            label: uiText('移到最后'),
            icon: 'move-last',
            disabled: idx === groupEntries.length - 1,
            onSelect: () => handleReorderClusterItems(entry.kind, moveArrayItem(orderedIds, idx, groupEntries.length - 1)),
          },
        )
      }
    }
    actions.push(
      { kind: 'separator', id: 'sep-delete' },
      {
        kind: 'item',
        id: 'remove',
        label: uiText('删除'),
        icon: 'delete',
        danger: true,
        onSelect: () => entry.remove(),
      },
    )

    setContextMenu({
      x: clientX,
      y: clientY,
      title: entry.name || uiText('附件操作'),
      openedByKeyboard,
      restoreFocusTo,
      actions,
    })
  }, [copyEntries, draft, editing, handleReorderClusterItems, saveEntries, uiText])

  const openGroupContextMenu = useCallback((
    group: (typeof groups)[number],
    clientX: number,
    clientY: number,
    openedByKeyboard?: boolean,
    restoreFocusTo?: HTMLElement | null,
  ) => {
    const isListOpen = open === group.key
    const actions: ComposerContextMenuAction[] = [
      {
        kind: 'item',
        id: 'copy-all',
        label: uiText('复制本组全部 ({{count}})', { count: group.entries.length }),
        icon: 'copy',
        onSelect: () => copyEntries(group.entries),
      },
      {
        kind: 'item',
        id: 'save-all',
        label: uiText('全部另存为…'),
        icon: 'save',
        onSelect: () => saveEntries(group.entries),
      },
      {
        kind: 'item',
        id: 'toggle-list',
        label: isListOpen ? uiText('关闭清单') : uiText('展开清单'),
        icon: 'list',
        onSelect: () => toggleGroup(isListOpen ? null : group.key),
      },
      { kind: 'separator', id: 'sep-group-del' },
      {
        kind: 'item',
        id: 'remove-all',
        label: uiText(group.remove),
        icon: 'delete',
        danger: true,
        onSelect: () => {
          group.entries.forEach((entry) => entry.remove())
          if (open === group.key) setOpen(null)
        },
      },
    ]
    setContextMenu({
      x: clientX,
      y: clientY,
      title: group.title,
      openedByKeyboard,
      restoreFocusTo,
      actions,
    })
  }, [copyEntries, open, saveEntries, toggleGroup, uiText])

  const handleOpenStripContextMenu = useCallback((input: {
    readonly clientX: number
    readonly clientY: number
    readonly openedByKeyboard?: boolean
    readonly restoreFocusTo?: HTMLElement | null
    readonly target:
      | { readonly kind: 'item'; readonly clusterKind: ComposerClusterKind; readonly itemId: string }
      | { readonly kind: 'cluster'; readonly clusterKind: ComposerClusterKind }
  }) => {
    const group = groups.find((candidate) => candidate.key === input.target.clusterKind)
    if (!group) return
    if (input.target.kind === 'cluster') {
      openGroupContextMenu(group, input.clientX, input.clientY, input.openedByKeyboard, input.restoreFocusTo)
      return
    }
    const targetId = input.target.itemId
    const entry = group.entries.find((candidate) => candidate.id === targetId)
    if (!entry) return
    openItemContextMenu(entry, group.entries, input.clientX, input.clientY, input.openedByKeyboard, input.restoreFocusTo)
  }, [groups, openGroupContextMenu, openItemContextMenu])

  const current = draft.visible ? groups.find((group) => group.key === open) : undefined
  const images = entries.filter((entry) => entry.kind === 'img')

  const decorateSectionRows = (sectionEntries: readonly InternalEntry[], groupKey: ComposerClusterKind): PrototypeComposerCapsuleRow[] => {
    const canReorder = (groupKey === 'img' || groupKey === 'drop' || groupKey === 'paste' || groupKey === 'sel') && sectionEntries.length > 1
    const orderedIds = sectionEntries.map((entry) => entry.id)
    return sectionEntries.map((entry, index) => ({
      ...entry.row,
      no: index + 1,
      contextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        openItemContextMenu(entry, sectionEntries, event.clientX, event.clientY, false, event.currentTarget)
      },
      moveUp: canReorder && index > 0
        ? () => handleReorderClusterItems(groupKey, moveArrayItem(orderedIds, index, index - 1))
        : undefined,
      moveDown: canReorder && index < sectionEntries.length - 1
        ? () => handleReorderClusterItems(groupKey, moveArrayItem(orderedIds, index, index + 1))
        : undefined,
    }))
  }

  const sections = current?.key === 'anno'
    ? [...new Set(current.entries.map((entry) => entry.host))].map((host) => ({
        title: uiText('批注 · {{source}}', { source: host ?? '' }),
        rows: decorateSectionRows(current.entries.filter((entry) => entry.host === host), 'anno'),
      }))
    : current
      ? [{
          title: current.title,
          rows: decorateSectionRows(current.entries, current.key),
          onReorderRows: (current.key === 'img' || current.key === 'drop' || current.key === 'paste' || current.key === 'sel') && current.entries.length > 1
            ? (orderedIds: readonly string[]) => handleReorderClusterItems(current.key, orderedIds)
            : undefined,
        }]
      : []

  const bg = (active: boolean) => active ? 'var(--selected)' : 'var(--surface-2)'
  const bd = (active: boolean) => active ? 'var(--border-strong)' : 'var(--border-subtle)'

  const clusters: ComposerClusterGroupView[] = groups.map((group) => {
    const summaryOnly = group.key === 'anno' || group.key === 'rev'
    const summaryLabel = group.entries.length === 1
      ? uiText(group.one)
      : uiText(group.count, { count: group.entries.length })
    const summaryTitle = group.key === 'rev'
      ? group.entries.map((entry) => entry.row.log.map((line) => line.x).join('\n')).join('\n\n')
      : group.title
    const isSolo = group.entries.length === 1
    const clusterItems: ComposerClusterItemView[] = group.entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      name: entry.name ?? entry.row.quote,
      subtitle: entry.subtitle,
      mediaSessionId: draft.sessionId,
      mediaSource: entry.source && !isChatWebReferenceSource(entry.source) && entry.source.media ? entry.source : undefined,
      storedMedia: entry.storedMedia,
      previewUrl: entry.previewUrl,
      annotated: entry.annotated,
      hasFileIcon: entry.row.hasFileIco,
      filePath: entry.row.fpath,
      pastedTitle: entry.pastedTitle,
      pastedLineCount: entry.pastedLineCount,
      removeLabel: isSolo
        ? uiText(group.remove)
        : uiText('移除 {{name}}', { name: entry.name ?? entry.row.quote }),
      onPrimaryClick: entry.onPrimaryClick,
      onEdit: entry.kind === 'img' ? entry.onEdit : undefined,
      onExpandToTextarea: entry.onExpandToTextarea,
      onRemove: (event) => {
        event.stopPropagation()
        entry.remove()
      },
    }))

    return {
      kind: group.key,
      summaryOnly,
      summaryLabel,
      summaryTitle,
      summaryOpen: current?.key === group.key,
      iconP1: ICON[group.key][0],
      iconP2: ICON[group.key][1] || undefined,
      copyAllLabel: uiText(group.copyAll),
      removeGroupLabel: uiText(group.remove),
      items: clusterItems,
      onSummaryClick: () => toggleGroup(current?.key === group.key ? null : group.key),
      onCopyAll: (event) => {
        event.stopPropagation()
        copyEntries(group.entries)
      },
      onRemoveAll: (event) => {
        event.stopPropagation()
        group.entries.forEach((entry) => entry.remove())
        if (current?.key === group.key) setOpen(null)
      },
    }
  })

  return {
    on: entries.length > 0,
    total: entries.length,
    clusters,
    contextMenu,
    closeContextMenu,
    handleReorderClusterItems,
    handleReorderClusters,
    handleOpenStripContextMenu,
    allChip: {
      label: entries.length === 1 ? uiText('1 项附件') : uiText('{{count}} 项附件', { count: entries.length }),
      title: uiText('展开看这一轮带上去的所有附件'),
      p1: ICON.drop[0],
      open: Boolean(current),
      bg: bg(Boolean(current)),
      bd: bd(Boolean(current)),
      click: () => toggleGroup(current ? null : groups[0]?.key ?? null),
      copyTitle: uiText('复制全部附件'),
      copy: entries.length > 1
        ? (event) => {
            event.stopPropagation()
            copyEntries(entries)
          }
        : undefined,
      contextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        setContextMenu({
          x: event.clientX,
          y: event.clientY,
          title: uiText('全部附件'),
          restoreFocusTo: event.currentTarget,
          actions: [
            {
              kind: 'item',
              id: 'copy-everything',
              label: uiText('复制全部 ({{count}})', { count: entries.length }),
              icon: 'copy',
              onSelect: () => copyEntries(entries),
            },
            {
              kind: 'item',
              id: 'save-everything',
              label: uiText('全部另存为…'),
              icon: 'save',
              onSelect: () => saveEntries(entries),
            },
            { kind: 'separator', id: 'sep-all-del' },
            {
              kind: 'item',
              id: 'remove-everything',
              label: uiText('移除全部附件'),
              icon: 'delete',
              danger: true,
              onSelect: () => {
                entries.forEach((entry) => entry.remove())
                setOpen(null)
              },
            },
          ],
        })
      },
    },
    chips: groups.map((group) => {
      const isImg = group.key === 'img'
      const solo = group.entries.length === 1 && (group.key === 'drop' || group.key === 'sel' || group.key === 'paste') ? group.entries[0]!.name : undefined
      return {
        id: group.key,
        label: isImg && images.length === 1
          ? (images[0]!.name!.length > 14 ? `${images[0]!.name!.slice(0, 13)}…` : images[0]!.name!)
          : group.entries.length === 1
            ? uiText(group.one)
            : uiText(group.count, { count: group.entries.length }),
        title: group.key === 'rev' ? group.entries.map((entry) => entry.row.log.map((line) => line.x).join('\n')).join('\n\n') : group.title,
        rmTitle: uiText(group.remove),
        copyTitle: uiText(group.copyAll),
        p1: ICON[group.key][0],
        p2: ICON[group.key][1],
        isImg,
        pencil: isImg && images.some((entry) => editing?.annotated(entry.id)),
        thumbs: isImg ? images.slice(0, 3).map((entry, index) => ({ id: entry.id, ml: index ? '-6px' : '0px', previewUrl: entry.row.previewUrl })) : [],
        fpath: solo,
        hasFileIco: Boolean(solo && group.key === 'drop'),
        noFileIco: !(solo && group.key === 'drop') && !isImg,
        open: current?.key === group.key,
        bg: bg(current?.key === group.key),
        bd: bd(current?.key === group.key),
        click: () => toggleGroup(current?.key === group.key ? null : group.key),
        copy: group.entries.length > 1
          ? (event) => {
              event.stopPropagation()
              copyEntries(group.entries)
            }
          : undefined,
        contextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          openGroupContextMenu(group, event.clientX, event.clientY, false, event.currentTarget)
        },
        remove: (event) => {
          event.stopPropagation()
          group.entries.forEach((entry) => entry.remove())
          if (current?.key === group.key) setOpen(null)
        },
      }
    }),
    listOn: Boolean(current),
    listTitle: current?.title ?? '',
    listCopyLabel: current ? uiText(current.copyAll) : undefined,
    listCopyAll: current
      ? (event) => {
          event.stopPropagation()
          copyEntries(current.entries)
        }
      : undefined,
    listSecs: sections,
    listMulti: current?.key === 'anno',
    close,
  }
}
