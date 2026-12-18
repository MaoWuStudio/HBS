// SPDX-License-Identifier: MPL-2.0
import type { ChangeEvent, ClipboardEvent, DragEvent, FocusEvent, KeyboardEvent, MouseEvent, RefObject } from 'react'

export type PrototypeComposerClick = (event: MouseEvent<HTMLElement>) => void
export interface PrototypeComposerRingSegment {
  readonly color: string
  readonly percent: number
}
export interface PrototypeComposerChip {
  id: 'perm' | 'ctx' | 'model' | string
  side: 'left' | 'right'
  aria: string
  label?: string
  p1?: string
  p2?: string
  expanded?: boolean
  needsSelection?: boolean
  ring?: string
  ringSegments?: readonly PrototypeComposerRingSegment[]
  color?: string
  bg?: string
}
export interface PrototypeComposerCapsule {
  id: string
  label: string
  title: string
  rmTitle: string
  copyTitle?: string
  open: boolean
  bg: string
  bd: string
  p1: string
  p2?: string
  hasFileIco: boolean
  noFileIco: boolean
  fpath?: string
  isImg: boolean
  /** 图片经编辑器改过：芯片右下角一枚铅笔角标 */
  pencil?: boolean
  thumbs: readonly { id: string; ml: string; previewUrl?: string }[]
  click: PrototypeComposerClick
  remove: PrototypeComposerClick
  copy?: PrototypeComposerClick
  contextMenu?: PrototypeComposerClick
}
export interface PrototypeComposerCapsuleRow {
  id: string
  no: number
  quote: string
  comment?: string
  isImage: boolean
  notImage: boolean
  previewUrl?: string
  hasFileIco: boolean
  fpath?: string
  expandTextOn?: boolean
  expandText?: PrototypeComposerClick
  hasAtts: boolean
  atts: readonly { id: string; name: string; isImg: boolean; isFile: boolean; previewUrl?: string; open?: PrototypeComposerClick; remove?: PrototypeComposerClick }[]
  hasAttMore: boolean
  attMore: string
  hasLog: boolean
  /** ws：CI 日志按行截断（pre），改动说明整段折行（pre-wrap） */
  log: readonly { x: string; ws?: 'pre' | 'pre-wrap' }[]
  /** 日志下面那颗「在 GitHub 上打开」，默认有 */
  openOn?: boolean
  /** 行尾的预览钮 */
  previewOn?: boolean
  /** 行尾的编辑/定位钮，默认有；改动说明与纯本地普通文件无编辑态时不显示 */
  editOn?: boolean
  editLabel?: string
  editIcon?: 'pencil' | 'open'
  preview?: PrototypeComposerClick
  open: PrototypeComposerClick
  edit: PrototypeComposerClick
  del: PrototypeComposerClick
  contextMenu?: PrototypeComposerClick
  moveUp?: () => void
  moveDown?: () => void
}
export interface PrototypeComposerCapsules {
  on: boolean
  total: number
  chips: readonly PrototypeComposerCapsule[]
  allChip: {
    label: string
    title: string
    open: boolean
    bg: string
    bd: string
    p1: string
    click: PrototypeComposerClick
    copyTitle?: string
    copy?: PrototypeComposerClick
    contextMenu?: PrototypeComposerClick
  }
  listOn: boolean
  listTitle: string
  listCopyLabel?: string
  listCopyAll?: PrototypeComposerClick
  listSecs: readonly {
    title: string
    rows: readonly PrototypeComposerCapsuleRow[]
    onReorderRows?: (orderedIds: readonly string[]) => void
  }[]
  listMulti: boolean
  close: () => void
}
export interface PrototypeComposerSlash {
  on: boolean
  rows: readonly { id: string; name: string; canonical?: string; source?: string; iconUrl?: string; argumentHint?: string; desc: string; d: string; d2: string; on: boolean; bg: string; hover: () => void; run: () => void }[]
  noHit: boolean
  hasSkills: boolean
  skillRows: readonly { id: string; name: string; desc: string; pick: () => void }[]
}
export interface PrototypeComposerPlus {
  open: boolean
  root: boolean
  drilled: boolean
  title: string
  tag: string
  back: () => void
  adds: readonly { id: string; label: string; p1: string; p2: string; key?: string; click: () => void }[]
  exts: readonly { id: string; name: string; initial: string; click: PrototypeComposerClick }[]
  items: readonly { id: string; t: string; click: PrototypeComposerClick }[]
}

/** The source input component's props, with application data replacing its sample rows. */
export interface PrototypeComposerProps<PreviewBlock = Readonly<Record<string, unknown>>> {
  canSend?: boolean
  leadingCommandPill?: { id: 'compact' | 'goal' | 'skill'; label: string; title: string; onClick?: () => void }
  value: string
  placeholder?: string
  blocked?: boolean
  focused?: boolean
  generating?: boolean
  allowRunningSend?: boolean
  sendLabel?: string
  sendUnavailableReason?: string
  queueSend?: boolean
  sending?: boolean
  big?: boolean
  preview?: boolean
  showMic?: boolean
  micState?: 'idle' | 'recording' | 'transcribing'
  micLevels?: readonly number[]
  showLiveCall?: boolean
  iconMode?: '' | 'color' | 'mono'
  previewBlocks?: readonly PreviewBlock[]
  slash?: PrototypeComposerSlash
  caps?: PrototypeComposerCapsules
  chips?: readonly PrototypeComposerChip[]
  plus?: PrototypeComposerPlus
  /** The matching message column, when this composer belongs to a side conversation. */
  messageScrollRef?: RefObject<HTMLElement | null>
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  onInput: (event: ChangeEvent<HTMLTextAreaElement>) => void
  onKey?: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  onFocus?: (event: FocusEvent<HTMLTextAreaElement>) => void
  onBlur?: (event: FocusEvent<HTMLTextAreaElement>) => void
  onSend: () => void
  onStop: () => void
  onPlus: PrototypeComposerClick
  onPlusClose: () => void
  onChip: (id: PrototypeComposerChip['id'], event: MouseEvent<HTMLElement>) => void
  onMic?: () => void
  onMicCancel?: () => void
  onMicSend?: () => void
  onLiveCall?: () => void
  onFiles: (input: { files: FileList | readonly File[]; from: '粘贴' | '拖入' }) => void
  onDropDataTransfer?: (dataTransfer: DataTransfer, options: { annotateImage: boolean }) => boolean
  onPasteClipboardBundle?: (html: string) => boolean
  onPasteLongText?: (text: string, selection: { start: number; end: number }) => boolean
  externalDragActive?: boolean
  externalDragAnnotate?: boolean
  onExternalDragReset?: () => void
  onBig?: (value: boolean) => void
  onPreview?: (value: boolean) => void
  onToast?: (message: string) => void
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void
  onDrop?: (event: DragEvent<HTMLTextAreaElement>) => void
}
