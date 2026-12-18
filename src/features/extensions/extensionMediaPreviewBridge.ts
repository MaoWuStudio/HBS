// SPDX-License-Identifier: MPL-2.0
import { createElement, lazy } from 'react'
import { sceneFormat, sceneResourceUris, type ScenePacket } from '@shared/workspace/scenePreview'
import type {
  HbsImageMarkupBox,
  HbsImageMarkupOp,
  HbsImageMarkupPoint,
  HbsImageMarkupRecord,
  HbsImageMarkupSavedPayload,
  HbsImageMarkupTool,
  HbsMediaPreviewEditImageRequest,
  HbsMediaPreviewEditImageResult,
  HbsMediaPreviewEvent,
  HbsMediaPreviewItem,
  HbsMediaPreviewOpenRequest,
  HbsMediaPreviewOpenResult,
  HbsMediaPreviewSource,
} from '@hongbaoshu/frontend-api/plugin'
import { CHAT_USER_TURN_FILE_MAX_BYTES } from '@shared/chat/chatUserTurnAttachmentLimits'
import { readChatStoredFile, type ChatStoredFile } from '@shared/chat/chatStoredFile'
import {
  EXTENSION_RESOURCE_SCHEME,
  type ExtensionAppDocument,
  type ExtensionResult,
} from '@shared/extensions/extensionContracts'
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES } from '@shared/runtime/context/runtimePromptImage'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import type { ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import type { ImageAnnotationOp, ImageAnnotationTool } from '@/features/chat/attachments/imageAnnotationOps'
import {
  classifyPlayableMediaKind,
  normalizeMediaMimeType,
  type PlayableMediaKind,
} from '@/features/chat/attachments/mediaClassification'
import type { WorkbenchFilePreviewItem } from '@/features/chat/attachments/WorkbenchFilePreviewDialog'
import type {
  WorkbenchMediaLightboxEditorBridge,
  WorkbenchMediaLightboxItem,
} from '@/features/chat/attachments/WorkbenchMediaLightbox'
import type {
  ImageEditRecord,
  ImageEditorSaveResult,
  ImageEditorSession,
} from '@/features/chat/composer/prototypeComposerImageEditor'

const EmbeddedScene = lazy(() => import('@/frontends/default/content/ScenePreview').then(m => ({ default: m.EmbeddedScenePreview })))

export type HostExtensionMediaPreviewSession =
  | Readonly<{
      kind: 'lightbox'
      sessionId: string
      title?: string
      items: readonly WorkbenchMediaLightboxItem[]
      initialIndex: number
      editorBridge?: WorkbenchMediaLightboxEditorBridge
      autoEnterEdit?: boolean
      initialEditTool?: ImageAnnotationTool
      closeOnSave?: boolean
      onClosed: () => void
    }>
  | Readonly<{
      kind: 'file-dialog'
      sessionId: string
      title?: string
      items: readonly WorkbenchFilePreviewItem[]
      initialIndex: number
      onClosed: () => void
    }>

export interface ExtensionMediaPreviewHostContext {
  readonly document: ExtensionAppDocument
  readonly host: typeof window.workbench
  readonly target: { readonly extensionId: string; readonly appId: string; readonly documentUrl: string }
  readonly activeImSession: () => string | null
  readonly activeSceneId: () => string | null
  readonly isCurrent: () => boolean
  readonly emitEvent: (event: HbsMediaPreviewEvent) => void
  readonly setSession: (
    updater:
      | HostExtensionMediaPreviewSession
      | null
      | ((current: HostExtensionMediaPreviewSession | null) => HostExtensionMediaPreviewSession | null),
  ) => void
  readonly addToast: (toast: { type: 'info' | 'success' | 'warning' | 'error'; message: string }) => void
}

const PUBLIC_TO_INTERNAL_TOOL: Readonly<Record<HbsImageMarkupTool, ImageAnnotationTool>> = {
  select: '选择',
  arrow: '箭头',
  rect: '矩形',
  oval: '椭圆',
  pen: '画笔',
  text: '文字',
  mosaic: '马赛克',
  eraser: '橡皮擦',
  crop: '裁剪',
}

const VALID_PUBLIC_TOOLS = new Set<string>(Object.keys(PUBLIC_TO_INTERNAL_TOOL))

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function base64ByteLength(value: string): number {
  const trimmed = value.replace(/\s+/gu, '')
  const pad = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - pad)
}

function validateBase64Payload(raw: string, maxBytes: number): { base64: string; byteLength: number } {
  const cleaned = raw.replace(/\s+/gu, '')
  if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(cleaned)) {
    throw new Error('无效的 Base64 媒体内容。')
  }
  const byteLength = base64ByteLength(cleaned)
  if (byteLength > maxBytes) {
    throw new Error('媒体内容超过预览允许的最大大小。')
  }
  return { base64: cleaned, byteLength }
}

function parseDataUrl(url: string): { mimeType: string; base64: string; byteLength: number } | null {
  const match = /^data:([^;,]+);base64,(.+)$/su.exec(url)
  if (!match?.[1] || !match[2]) return null
  const mimeType = normalizeMediaMimeType(match[1])
  if (!mimeType) return null
  const validated = validateBase64Payload(match[2], CHAT_USER_TURN_FILE_MAX_BYTES)
  return { mimeType, base64: validated.base64, byteLength: validated.byteLength }
}

function assertAuthorizedExtensionUrl(rawUrl: string, documentUrl: string): 'hbs-media' | 'data' | 'hbs-extension' {
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new Error('媒体地址不能为空。')
  if (parseWorkbenchMediaUrl(trimmed) !== null) return 'hbs-media'
  if (/^data:/iu.test(trimmed)) {
    if (!parseDataUrl(trimmed)) throw new Error('不支持的 Data URL 媒体格式。')
    return 'data'
  }
  let parsedTarget: URL
  let parsedDocument: URL
  try {
    parsedTarget = new URL(trimmed)
    parsedDocument = new URL(documentUrl)
  } catch {
    throw new Error('无效的媒体资源地址。')
  }
  if (
    parsedTarget.protocol !== `${EXTENSION_RESOURCE_SCHEME}:`
    || parsedDocument.protocol !== `${EXTENSION_RESOURCE_SCHEME}:`
    || parsedTarget.hostname !== parsedDocument.hostname
    || parsedTarget.username
    || parsedTarget.password
    || parsedTarget.port
    || parsedTarget.pathname.startsWith('/.hbs-app/')
  ) {
    throw new Error('媒体资源地址未授权或不属于当前应用文档。')
  }
  return 'hbs-extension'
}

function parseMarkupTool(value: unknown): HbsImageMarkupTool | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !VALID_PUBLIC_TOOLS.has(value)) {
    throw new Error('不支持的图片标注工具。')
  }
  return value as HbsImageMarkupTool
}

function parseMarkupPoint(value: unknown): HbsImageMarkupPoint {
  if (!Array.isArray(value) || value.length !== 2 || !isFiniteNumber(value[0]) || !isFiniteNumber(value[1])) {
    throw new Error('无效的图片标注坐标点。')
  }
  return [value[0], value[1]]
}

function parseMarkupBox(value: unknown): HbsImageMarkupBox {
  if (!isRecord(value) || !isFiniteNumber(value.x) || !isFiniteNumber(value.y) || !isFiniteNumber(value.w) || !isFiniteNumber(value.h)) {
    throw new Error('无效的图片裁剪区域。')
  }
  return { x: value.x, y: value.y, w: value.w, h: value.h }
}

function parseMarkupOp(value: unknown): HbsImageMarkupOp {
  if (!isRecord(value) || typeof value.t !== 'string') {
    throw new Error('无效的图片标注操作。')
  }
  if (value.t === 'arrow') {
    if (
      !isFiniteNumber(value.x1) || !isFiniteNumber(value.y1)
      || !isFiniteNumber(value.x2) || !isFiniteNumber(value.y2)
      || typeof value.c !== 'string' || !isFiniteNumber(value.lw)
    ) throw new Error('无效的箭头标注参数。')
    return { t: 'arrow', x1: value.x1, y1: value.y1, x2: value.x2, y2: value.y2, c: value.c, lw: value.lw }
  }
  if (value.t === 'rect' || value.t === 'oval') {
    if (
      !isFiniteNumber(value.x) || !isFiniteNumber(value.y)
      || !isFiniteNumber(value.w) || !isFiniteNumber(value.h)
      || typeof value.c !== 'string' || !isFiniteNumber(value.lw)
    ) throw new Error('无效的图形标注参数。')
    return { t: value.t, x: value.x, y: value.y, w: value.w, h: value.h, c: value.c, lw: value.lw }
  }
  if (value.t === 'pen') {
    if (!Array.isArray(value.pts) || typeof value.c !== 'string' || !isFiniteNumber(value.lw)) {
      throw new Error('无效的画笔标注参数。')
    }
    return { t: 'pen', pts: value.pts.map(parseMarkupPoint), c: value.c, lw: value.lw }
  }
  if (value.t === 'text') {
    if (
      !isFiniteNumber(value.x) || !isFiniteNumber(value.y)
      || !isFiniteNumber(value.s) || typeof value.txt !== 'string' || typeof value.c !== 'string'
    ) throw new Error('无效的文字标注参数。')
    return { t: 'text', x: value.x, y: value.y, s: value.s, txt: value.txt, c: value.c }
  }
  if (value.t === 'mosaic') {
    if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y) || !isFiniteNumber(value.w) || !isFiniteNumber(value.h)) {
      throw new Error('无效的马赛克标注参数。')
    }
    return { t: 'mosaic', x: value.x, y: value.y, w: value.w, h: value.h }
  }
  if (value.t === 'mzpen') {
    if (!Array.isArray(value.pts) || !isFiniteNumber(value.lw)) {
      throw new Error('无效的涂抹马赛克参数。')
    }
    return { t: 'mzpen', pts: value.pts.map(parseMarkupPoint), lw: value.lw }
  }
  throw new Error('不支持的图片标注操作类型。')
}

function parseMarkupRecord(value: unknown): HbsImageMarkupRecord | null {
  if (value === undefined || value === null) return null
  if (!isRecord(value) || !isRecord(value.original)) {
    throw new Error('无效的图片标注记录。')
  }
  if (typeof value.original.base64 !== 'string' || !isNonEmptyString(value.original.mimeType)) {
    throw new Error('无效的图片标注原图记录。')
  }
  const validated = validateBase64Payload(value.original.base64, CHAT_USER_TURN_FILE_MAX_BYTES)
  if (!isFiniteNumber(value.width) || value.width <= 0 || !isFiniteNumber(value.height) || value.height <= 0) {
    throw new Error('无效的图片标注尺寸。')
  }
  if (!Array.isArray(value.ops)) {
    throw new Error('无效的图片标注操作列表。')
  }
  return {
    original: { base64: validated.base64, mimeType: normalizeMediaMimeType(value.original.mimeType) || 'image/png' },
    width: value.width,
    height: value.height,
    ops: value.ops.map(parseMarkupOp),
    crop: value.crop === null || value.crop === undefined ? null : parseMarkupBox(value.crop),
  }
}

function parsePreviewSource(raw: unknown, documentUrl: string): HbsMediaPreviewSource {
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    throw new Error('无效的媒体来源。')
  }
  if (raw.kind === 'base64') {
    if (typeof raw.base64 !== 'string' || !isNonEmptyString(raw.mimeType)) {
      throw new Error('Base64 媒体来源缺少内容或 MIME 类型。')
    }
    const validated = validateBase64Payload(raw.base64, CHAT_USER_TURN_FILE_MAX_BYTES)
    return {
      kind: 'base64',
      base64: validated.base64,
      mimeType: normalizeMediaMimeType(raw.mimeType) || 'application/octet-stream',
    }
  }
  if (raw.kind === 'extension-url') {
    if (!isNonEmptyString(raw.url)) throw new Error('媒体资源 URL 不能为空。')
    assertAuthorizedExtensionUrl(raw.url, documentUrl)
    return {
      kind: 'extension-url',
      url: raw.url.trim(),
      ...(isNonEmptyString(raw.mimeType) ? { mimeType: normalizeMediaMimeType(raw.mimeType) } : {}),
    }
  }
  if (raw.kind === 'workspace-slot') {
    if (!isNonEmptyString(raw.collectionId) || !isNonEmptyString(raw.relativePath)) {
      throw new Error('工作区槽位媒体来源缺少标识或相对路径。')
    }
    if (raw.rootIndex !== undefined && (typeof raw.rootIndex !== 'number' || !Number.isSafeInteger(raw.rootIndex) || raw.rootIndex < 0)) {
      throw new Error('工作区槽位 rootIndex 无效。')
    }
    if (raw.slotId !== undefined && !isNonEmptyString(raw.slotId)) {
      throw new Error('工作区槽位 slotId 无效。')
    }
    return {
      kind: 'workspace-slot',
      collectionId: raw.collectionId.trim(),
      relativePath: raw.relativePath.trim(),
      ...(raw.rootIndex !== undefined ? { rootIndex: raw.rootIndex } : {}),
      ...(isNonEmptyString(raw.slotId) ? { slotId: raw.slotId.trim() } : {}),
    }
  }
  if (raw.kind === 'assistant-attachment') {
    if (
      !isNonEmptyString(raw.sessionId)
      || !isNonEmptyString(raw.messageId)
      || typeof raw.index !== 'number'
      || !Number.isSafeInteger(raw.index)
      || raw.index < 0
    ) {
      throw new Error('助手附件来源参数无效。')
    }
    return {
      kind: 'assistant-attachment',
      sessionId: raw.sessionId.trim(),
      messageId: raw.messageId.trim(),
      index: raw.index,
      ...(isNonEmptyString(raw.historyOf) ? { historyOf: raw.historyOf.trim() } : {}),
      ...(isNonEmptyString(raw.spaceId) ? { spaceId: raw.spaceId.trim() } : {}),
      ...(isNonEmptyString(raw.asAccountId) ? { asAccountId: raw.asAccountId.trim() } : {}),
    }
  }
  throw new Error('不支持的媒体来源类型。')
}

interface NormalizedMediaMarker {
  readonly timeSec: number
  readonly label: string
}

type NormalizedMediaPreviewItem = HbsMediaPreviewItem & {
  readonly durationSec?: number
  readonly markers?: readonly NormalizedMediaMarker[]
}

function parseMediaMarkers(raw: unknown): NormalizedMediaMarker[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: NormalizedMediaMarker[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.timeSec !== 'number' || !Number.isFinite(item.timeSec) || item.timeSec < 0 || !isNonEmptyString(item.label)) {
      continue
    }
    out.push({ timeSec: item.timeSec, label: item.label.trim() })
  }
  return out.length > 0 ? out : undefined
}

function parsePreviewItem(raw: unknown, documentUrl: string): NormalizedMediaPreviewItem {
  if (!isRecord(raw) || !isNonEmptyString(raw.id) || !isNonEmptyString(raw.name)) {
    throw new Error('媒体预览条目缺少有效的 id 或 name。')
  }
  const source = parsePreviewSource(raw.source, documentUrl)
  const editRecord = raw.editRecord !== undefined ? parseMarkupRecord(raw.editRecord) : undefined
  const markers = parseMediaMarkers(raw.markers)
  return {
    id: raw.id.trim(),
    name: raw.name.trim(),
    source,
    ...(isNonEmptyString(raw.mimeType) ? { mimeType: normalizeMediaMimeType(raw.mimeType) } : {}),
    ...(typeof raw.byteLength === 'number' && Number.isSafeInteger(raw.byteLength) && raw.byteLength >= 0 ? { byteLength: raw.byteLength } : {}),
    ...(typeof raw.durationSec === 'number' && Number.isFinite(raw.durationSec) && raw.durationSec >= 0 ? { durationSec: raw.durationSec } : {}),
    ...(markers ? { markers } : {}),
    ...(isNonEmptyString(raw.statusBadge) ? { statusBadge: raw.statusBadge.trim() } : {}),
    ...(typeof raw.annotated === 'boolean' ? { annotated: raw.annotated } : {}),
    ...(typeof raw.allowAnnotate === 'boolean' ? { allowAnnotate: raw.allowAnnotate } : {}),
    ...(typeof raw.allowQuote === 'boolean' ? { allowQuote: raw.allowQuote } : {}),
    ...(typeof raw.allowRemove === 'boolean' ? { allowRemove: raw.allowRemove } : {}),
    ...(editRecord !== undefined ? { editRecord } : {}),
  }
}

type NormalizedMediaPreviewOpenRequest = Omit<HbsMediaPreviewOpenRequest, 'items'> & {
  readonly items: readonly NormalizedMediaPreviewItem[]
}

function parseOpenRequest(raw: unknown, documentUrl: string): NormalizedMediaPreviewOpenRequest {
  if (!isRecord(raw) || !Array.isArray(raw.items) || raw.items.length === 0) {
    throw new Error('media-preview:open 至少需要一个预览条目。')
  }
  const items = raw.items.map((item) => parsePreviewItem(item, documentUrl))
  const initialIndex = raw.initialIndex === undefined
    ? 0
    : typeof raw.initialIndex === 'number' && Number.isSafeInteger(raw.initialIndex) && raw.initialIndex >= 0
      ? Math.min(raw.initialIndex, items.length - 1)
      : 0
  return {
    items,
    initialIndex,
    ...(isNonEmptyString(raw.title) ? { title: raw.title.trim() } : {}),
    ...(typeof raw.startInEditMode === 'boolean' ? { startInEditMode: raw.startInEditMode } : {}),
    ...(raw.initialEditTool !== undefined ? { initialEditTool: parseMarkupTool(raw.initialEditTool) } : {}),
  }
}

function parseEditImageRequest(raw: unknown, documentUrl: string): HbsMediaPreviewEditImageRequest {
  if (!isRecord(raw) || !isNonEmptyString(raw.name)) {
    throw new Error('media-preview:edit-image 缺少有效的图片名称。')
  }
  return {
    ...(isNonEmptyString(raw.id) ? { id: raw.id.trim() } : {}),
    name: raw.name.trim(),
    source: parsePreviewSource(raw.source, documentUrl),
    ...(raw.editRecord !== undefined ? { editRecord: parseMarkupRecord(raw.editRecord) } : {}),
    ...(raw.initialTool !== undefined ? { initialTool: parseMarkupTool(raw.initialTool) } : {}),
    ...(isNonEmptyString(raw.title) ? { title: raw.title.trim() } : {}),
  }
}

function toInternalEditRecord(record: HbsImageMarkupRecord | null | undefined): ImageEditRecord | null {
  if (!record) return null
  return {
    original: { content: record.original.base64, mimeType: record.original.mimeType },
    width: record.width,
    height: record.height,
    ops: record.ops as readonly ImageAnnotationOp[],
    crop: record.crop,
  }
}

function toPublicMarkupRecord(record: ImageEditRecord | null): HbsImageMarkupRecord | null {
  if (!record) return null
  const ops: HbsImageMarkupOp[] = []
  for (const op of record.ops) {
    if (op.t !== 'pin') ops.push(op)
  }
  return {
    original: { base64: record.original.content, mimeType: record.original.mimeType },
    width: record.width,
    height: record.height,
    ops,
    crop: record.crop,
  }
}

interface ResolvedPreviewDescriptor {
  readonly name: string
  readonly mimeType: string
  readonly byteLength?: number
  readonly mediaKind: PlayableMediaKind | null
  readonly externalUrl?: string
  readonly displayUrl?: string
  readonly posterUrl?: string
  readonly resourceUrl?: string
  readonly inlineBase64?: string
  readonly storedFile?: ChatStoredFile
  readonly previewSource?: ChatAttachmentPreviewSource
}

async function resolveResourceViaMain(
  ctx: ExtensionMediaPreviewHostContext,
  input: { url: string; mode: 'bytes' | 'media-url'; displayName?: string; mimeTypeHint?: string },
): Promise<
  | { url: string; mimeType: string; byteLength: number }
  | { base64: string; mimeType: string; byteLength: number }
> {
  if (typeof ctx.host.extensionsAdvancedRequest !== 'function') {
    throw new Error('当前宿主环境暂不支持解析插件媒体资源。')
  }
  const response = await ctx.host.extensionsAdvancedRequest({
    ...ctx.target,
    request: {
      type: 'media-preview:resolve-resource',
      url: input.url,
      mode: input.mode,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.mimeTypeHint ? { mimeTypeHint: input.mimeTypeHint } : {}),
    },
  })
  if (!response.ok) throw new Error(response.error.message)
  const raw: unknown = response.value
  if (!isRecord(raw) || typeof raw.mimeType !== 'string' || typeof raw.byteLength !== 'number') {
    throw new Error('宿主返回了无效的媒体资源结果。')
  }
  if (input.mode === 'media-url') {
    if (typeof raw.url !== 'string' || !parseWorkbenchMediaUrl(raw.url)) {
      throw new Error('宿主未返回有效的媒体预览地址。')
    }
    return { url: raw.url, mimeType: normalizeMediaMimeType(raw.mimeType), byteLength: raw.byteLength }
  }
  if (typeof raw.base64 !== 'string') {
    throw new Error('宿主未返回有效的媒体字节内容。')
  }
  return { base64: raw.base64, mimeType: normalizeMediaMimeType(raw.mimeType), byteLength: raw.byteLength }
}

async function resolvePreviewDescriptor(
  item: Pick<HbsMediaPreviewItem, 'name' | 'mimeType' | 'byteLength' | 'source'>,
  ctx: ExtensionMediaPreviewHostContext,
): Promise<ResolvedPreviewDescriptor> {
  const { source } = item

  if (source.kind === 'base64') {
    const mimeType = normalizeMediaMimeType(source.mimeType || item.mimeType) || 'application/octet-stream'
    const byteLength = item.byteLength ?? base64ByteLength(source.base64)
    const mediaKind = classifyPlayableMediaKind({ name: item.name, mimeType })
    const dataUrl = `data:${mimeType};base64,${source.base64}`
    return {
      name: item.name,
      mimeType,
      byteLength,
      mediaKind,
      displayUrl: dataUrl,
      inlineBase64: source.base64,
      previewSource: { draftInlineContent: source.base64, name: item.name, mimeType },
    }
  }

  if (source.kind === 'assistant-attachment') {
    if (!ctx.document.capabilities?.assistantHubV1) {
      throw new Error('未授予 assistantHubV1 能力，无法读取助手附件。')
    }
    if (source.spaceId) {
      if (ctx.document.bundledSecretary && source.spaceId !== ctx.activeSceneId()) {
        throw new Error('档案空间已切换，附件预览已失效。')
      }
      const response = await ctx.host.extensionsWorkbenchRequest({
        ...ctx.target,
        capability: 'assistantHubV1',
        request: {
          method: 'spaceMedia',
          input: {
            spaceId: source.spaceId,
            channelId: source.sessionId,
            asAccountId: source.asAccountId,
            messageId: source.messageId,
            index: source.index,
            preview: true,
          },
        },
      })
      if (!response.ok) throw new Error(response.error.message)
      const raw: unknown = response.value
      if (!isRecord(raw) || typeof raw.url !== 'string' || typeof raw.name !== 'string' || typeof raw.mimeType !== 'string') {
        throw new Error('附件预览不可用。')
      }
      const mimeType = normalizeMediaMimeType(raw.mimeType || item.mimeType) || 'application/octet-stream'
      const content = typeof raw.content === 'string' && raw.content ? raw.content : undefined
      const mediaKind = classifyPlayableMediaKind({ name: raw.name, mimeType })
      const isMediaScheme = parseWorkbenchMediaUrl(raw.url) !== null
      return {
        name: raw.name,
        mimeType,
        byteLength: item.byteLength ?? (content ? base64ByteLength(content) : undefined),
        mediaKind,
        displayUrl: raw.url,
        ...(isMediaScheme ? { resourceUrl: raw.url } : {}),
        ...(content ? { inlineBase64: content, previewSource: { draftInlineContent: content, name: raw.name, mimeType } } : {}),
      }
    }

    const activeSession = ctx.activeImSession()
    if (ctx.document.bundledSecretary && (!activeSession || (source.sessionId !== activeSession && source.historyOf !== activeSession))) {
      throw new Error('会话已切换，附件预览不可用。')
    }
    const response = await ctx.host.extensionsWorkbenchRequest({
      ...ctx.target,
      capability: 'assistantHubV1',
      request: {
        method: 'media',
        input: {
          sessionId: source.sessionId,
          historyOf: activeSession ?? source.historyOf ?? source.sessionId,
          id: source.messageId,
          index: source.index,
        },
      },
    })
    if (!response.ok) throw new Error(response.error.message)
    const file: unknown = response.value
    if (!isRecord(file)) throw new Error('附件预览不可用。')
    if (typeof file.external === 'string' && file.external.trim()) {
      return {
        name: item.name,
        mimeType: normalizeMediaMimeType(item.mimeType) || 'application/octet-stream',
        mediaKind: null,
        externalUrl: file.external.trim(),
      }
    }
    const storedFile = readChatStoredFile(file.storedFile)
    const isMediaScheme = typeof file.url === 'string' && parseWorkbenchMediaUrl(file.url) !== null
    if ((!storedFile && !isMediaScheme) || typeof file.name !== 'string' || typeof file.mimeType !== 'string' || typeof file.url !== 'string') {
      throw new Error('附件预览不可用。')
    }
    const mimeType = normalizeMediaMimeType(file.mimeType || item.mimeType) || 'application/octet-stream'
    const mediaKind = classifyPlayableMediaKind({ name: file.name, mimeType })
    const posterUrl = typeof file.posterUrl === 'string' && parseWorkbenchMediaUrl(file.posterUrl) !== null ? file.posterUrl : undefined
    return {
      name: file.name,
      mimeType,
      ...(storedFile ? { byteLength: storedFile.byteLength } : item.byteLength !== undefined ? { byteLength: item.byteLength } : {}),
      mediaKind,
      displayUrl: file.url,
      ...(posterUrl ? { posterUrl } : {}),
      ...(isMediaScheme ? { resourceUrl: file.url } : {}),
      ...(storedFile ? { storedFile, previewSource: { draftStoredFile: storedFile, name: file.name, mimeType } } : {}),
    }
  }

  let extensionUrl: string
  let hintMime = normalizeMediaMimeType(item.mimeType)
  if (source.kind === 'workspace-slot') {
    if (!ctx.document.capabilities?.workspaceSlotsV1) {
      throw new Error('未授予 workspaceSlotsV1 能力，无法读取工作区槽位资源。')
    }
    if (typeof ctx.host.extensionsAdvancedRequest !== 'function') {
      throw new Error('当前宿主环境暂不支持读取工作区槽位资源。')
    }
    const resolved = await ctx.host.extensionsAdvancedRequest({
      ...ctx.target,
      request: {
        type: 'workspace-slots:request',
        action: {
          type: 'resolve-asset-url',
          id: source.collectionId,
          rootIndex: source.rootIndex ?? 0,
          relativePath: source.relativePath,
          ...(source.slotId ? { slotId: source.slotId } : {}),
        },
      },
    })
    if (!resolved.ok) throw new Error(resolved.error.message)
    if (typeof resolved.value !== 'string') throw new Error('未能解析工作区槽位媒体地址。')
    extensionUrl = resolved.value
    assertAuthorizedExtensionUrl(extensionUrl, ctx.document.url)
  } else {
    extensionUrl = source.url
    hintMime = normalizeMediaMimeType(source.mimeType || item.mimeType)
  }

  const schemeKind = assertAuthorizedExtensionUrl(extensionUrl, ctx.document.url)
  if (schemeKind === 'data') {
    const parsed = parseDataUrl(extensionUrl)!
    const mimeType = parsed.mimeType || hintMime || 'application/octet-stream'
    return {
      name: item.name,
      mimeType,
      byteLength: item.byteLength ?? parsed.byteLength,
      mediaKind: classifyPlayableMediaKind({ name: item.name, mimeType }),
      displayUrl: extensionUrl,
      inlineBase64: parsed.base64,
      previewSource: { draftInlineContent: parsed.base64, name: item.name, mimeType },
    }
  }

  let mimeType = hintMime
  let byteLength = item.byteLength
  let mediaKind = classifyPlayableMediaKind({ name: item.name, mimeType })

  // `index.html` CSP `media-src` only permits `hbs-media:` (not `hbs-extension:`).
  // Mint a Main-owned `hbs-media://` capability URL for audio/video playback,
  // or when MIME type is unknown and must be sniffed by Main.
  if (schemeKind === 'hbs-extension' && (mediaKind === 'video' || mediaKind === 'audio')) {
    const minted = await resolveResourceViaMain(ctx, {
      url: extensionUrl,
      mode: 'media-url',
      displayName: item.name,
      mimeTypeHint: mimeType || undefined,
    })
    if ('url' in minted) {
      mimeType = minted.mimeType || mimeType
      byteLength = byteLength ?? minted.byteLength
      return {
        name: item.name,
        mimeType: mimeType || 'application/octet-stream',
        byteLength,
        mediaKind: classifyPlayableMediaKind({ name: item.name, mimeType }) ?? mediaKind,
        displayUrl: minted.url,
        resourceUrl: extensionUrl,
      }
    }
  }

  if (mediaKind === 'image' || mediaKind === 'video' || mediaKind === 'audio') {
    return {
      name: item.name,
      mimeType: mimeType || (mediaKind === 'image' ? 'image/png' : mediaKind === 'video' ? 'video/mp4' : 'audio/mpeg'),
      byteLength,
      mediaKind,
      displayUrl: extensionUrl,
      resourceUrl: extensionUrl,
    }
  }

  // Non-media file (`WorkbenchFilePreviewDialog`): hydrate bytes via Main so PDF / Office / CSV / Markdown / ZIP / Code all work cleanly.
  const fetched = await resolveResourceViaMain(ctx, {
    url: extensionUrl,
    mode: 'bytes',
    displayName: item.name,
    mimeTypeHint: mimeType || undefined,
  })
  if (!('base64' in fetched)) {
    throw new Error('未能读取文件预览内容。')
  }
  mimeType = fetched.mimeType || mimeType || 'application/octet-stream'
  byteLength = fetched.byteLength
  mediaKind = classifyPlayableMediaKind({ name: item.name, mimeType })
  if (mediaKind === 'image' || mediaKind === 'video' || mediaKind === 'audio') {
    const displayUrl = schemeKind === 'hbs-extension' && mediaKind !== 'image'
      ? `data:${mimeType};base64,${fetched.base64}`
      : extensionUrl
    return {
      name: item.name,
      mimeType,
      byteLength,
      mediaKind,
      displayUrl,
      resourceUrl: extensionUrl,
      inlineBase64: fetched.base64,
    }
  }
  return {
    name: item.name,
    mimeType,
    byteLength,
    mediaKind: null,
    inlineBase64: fetched.base64,
    previewSource: { draftInlineContent: fetched.base64, name: item.name, mimeType },
  }
}

function createBytesResolver(
  descriptor: ResolvedPreviewDescriptor,
  ctx: ExtensionMediaPreviewHostContext,
  cache: Map<string, { readonly base64: string; readonly mimeType: string }>,
  cacheKey: string,
): (() => Promise<{ readonly base64: string; readonly mimeType: string } | null>) | undefined {
  if (descriptor.inlineBase64) {
    const fixed = { base64: descriptor.inlineBase64, mimeType: descriptor.mimeType || 'image/png' }
    cache.set(cacheKey, fixed)
    return async () => cache.get(cacheKey) ?? fixed
  }
  if (!descriptor.resourceUrl || !ctx.document.capabilities?.mediaPreviewV1) {
    return undefined
  }
  const resourceUrl = descriptor.resourceUrl
  return async () => {
    const existing = cache.get(cacheKey)
    if (existing) return existing
    const resolved = await resolveResourceViaMain(ctx, {
      url: resourceUrl,
      mode: 'bytes',
      displayName: descriptor.name,
      mimeTypeHint: descriptor.mimeType || undefined,
    })
    if (!('base64' in resolved)) return null
    const value = { base64: resolved.base64, mimeType: resolved.mimeType || descriptor.mimeType || 'image/png' }
    cache.set(cacheKey, value)
    return value
  }
}

export async function handleExtensionMediaPreviewOpen(
  raw: unknown,
  ctx: ExtensionMediaPreviewHostContext,
): Promise<ExtensionResult<HbsMediaPreviewOpenResult>> {
  const access = ctx.document.capabilities?.mediaPreviewV1
  if (!access) {
    return { ok: false, error: { code: 'unavailable', message: 'mediaPreviewV1 capability is not granted.' } }
  }
  const request = parseOpenRequest(raw, ctx.document.url)
  const requiresWrite = Boolean(request.startInEditMode || request.items.some((item) => item.allowAnnotate))
  if (requiresWrite && access !== 'read-write') {
    return { ok: false, error: { code: 'unavailable', message: 'mediaPreviewV1 read-write access is required for image markup.' } }
  }

  const initialIdx = request.initialIndex ?? 0
  const initialSourceItem = request.items[initialIdx]!
  const initialResolved = await resolvePreviewDescriptor(initialSourceItem, ctx)
  if (!ctx.isCurrent()) {
    return { ok: false, error: { code: 'unavailable', message: 'Extension app instance retired.' } }
  }

  const sessionId = crypto.randomUUID()
  if (initialResolved.externalUrl) {
    await ctx.host.browserWorkbenchOpenExternalLink({ url: initialResolved.externalUrl })
    return { ok: true, value: { sessionId, presentation: 'external' } }
  }

  let closedEmitted = false
  const handleClosed = () => {
    ctx.setSession((current) => (current?.sessionId === sessionId ? null : current))
    if (!closedEmitted) {
      closedEmitted = true
      ctx.emitEvent({ type: 'closed', sessionId })
    }
  }

  if (initialResolved.mediaKind || sceneFormat(initialSourceItem.name)) {
    const bytesCache = new Map<string, { readonly base64: string; readonly mimeType: string }>()
    const editRecords = new Map<string, ImageEditRecord | null>()
    const descriptors = new Map<string, ResolvedPreviewDescriptor>([[initialSourceItem.id, initialResolved]])
    const sourceItemsById = new Map<string, HbsMediaPreviewItem>()
    const pendingSavedById = new Map<string, HbsImageMarkupSavedPayload>()

    const mediaEntries: HbsMediaPreviewItem[] = []
    let mappedInitialIndex = 0
    for (let i = 0; i < request.items.length; i += 1) {
      const candidate = request.items[i]!
      if (i === initialIdx) {
        mappedInitialIndex = mediaEntries.length
        mediaEntries.push(candidate)
        sourceItemsById.set(candidate.id, candidate)
        if (candidate.editRecord) editRecords.set(candidate.id, toInternalEditRecord(candidate.editRecord))
        continue
      }
      const staticKind = classifyPlayableMediaKind({ name: candidate.name, mimeType: candidate.mimeType })
      if (staticKind || sceneFormat(candidate.name)) {
        mediaEntries.push(candidate)
        sourceItemsById.set(candidate.id, candidate)
        if (candidate.editRecord) editRecords.set(candidate.id, toInternalEditRecord(candidate.editRecord))
      }
    }

    const buildLightboxItem = (
      entry: NormalizedMediaPreviewItem,
      resolved?: ResolvedPreviewDescriptor,
    ): WorkbenchMediaLightboxItem => {
      const kind: PlayableMediaKind = resolved?.mediaKind
        ?? classifyPlayableMediaKind({ name: entry.name, mimeType: entry.mimeType })
        ?? 'image'
      const cached = bytesCache.get(entry.id)
      const currentSrc = cached
        ? `data:${cached.mimeType};base64,${cached.base64}`
        : resolved?.displayUrl
      const resolveBytes = resolved
        ? createBytesResolver(resolved, ctx, bytesCache, entry.id)
        : undefined
      const format = sceneFormat(entry.name)
      if (format) {
        const state = {}
        // A preview descriptor only authorizes its own bytes, never arbitrary sibling files.
        const load = async (): Promise<ScenePacket> => {
          if (!ctx.isCurrent() || closedEmitted) throw new Error('scene_retired')
          const descriptor = resolved ?? await resolvePreviewDescriptor(entry, ctx)
          const data = await createBytesResolver(descriptor, ctx, bytesCache, entry.id)?.()
          if (!data || !ctx.isCurrent() || closedEmitted) throw new Error('scene_unavailable')
          const bytes = Uint8Array.fromBase64(data.base64)
          if ((format === 'gltf' || format === 'glb') && sceneResourceUris(bytes, format === 'glb').size) throw new Error('scene_external_resource')
          const digest = await crypto.subtle.digest('SHA-256', bytes)
          if (!ctx.isCurrent() || closedEmitted) throw new Error('scene_retired')
          const revision = new Uint8Array(digest).toHex()
          return { format, bytes, revision, bundleRevision: revision, resources: [] }
        }
        return {
          id: entry.id, name: entry.name, kind: 'scene', byteLength: resolved?.byteLength ?? entry.byteLength,
          renderScene: onThumbnail => createElement(EmbeddedScene, { name: entry.name, load, onThumbnail, state }),
        }
      }
      const currentRecord = editRecords.get(entry.id)
      const annotated = currentRecord !== undefined
        ? Boolean(currentRecord && (currentRecord.ops.length > 0 || currentRecord.crop !== null))
        : Boolean(entry.annotated)
      return {
        id: entry.id,
        kind,
        name: resolved?.name ?? entry.name,
        src: currentSrc,
        ...(resolved?.posterUrl ? { posterUrl: resolved.posterUrl } : {}),
        ...(entry.durationSec !== undefined ? { durationSec: entry.durationSec } : {}),
        ...(entry.markers ? { markers: entry.markers } : {}),
        mimeType: cached?.mimeType ?? resolved?.mimeType ?? entry.mimeType,
        byteLength: cached ? base64ByteLength(cached.base64) : (resolved?.byteLength ?? entry.byteLength),
        storedSource: resolved?.storedFile ? resolved.previewSource : undefined,
        annotated,
        resolveBytes,
        ...(entry.allowQuote
          ? {
              onQuoteToComposer: (timeRange) => {
                ctx.emitEvent({
                  type: 'quote',
                  sessionId,
                  itemId: entry.id,
                  ...(timeRange ? { timeRange } : {}),
                })
              },
            }
          : {}),
        ...(entry.allowRemove
          ? {
              onRemove: () => {
                ctx.setSession((current) => {
                  if (!current || current.sessionId !== sessionId || current.kind !== 'lightbox') return current
                  const remaining = current.items.filter((item) => item.id !== entry.id)
                  if (remaining.length === 0) return null
                  return { ...current, items: remaining }
                })
                ctx.emitEvent({ type: 'remove', sessionId, itemId: entry.id })
              },
            }
          : {}),
      }
    }

    const anyEditable = mediaEntries.some((entry) => entry.allowAnnotate)
    const editorBridge: WorkbenchMediaLightboxEditorBridge | undefined = anyEditable
      ? {
          enablePins: false,
          getSession: (attachmentId, initialTool): ImageEditorSession | null => {
            const entry = sourceItemsById.get(attachmentId)
            if (!entry?.allowAnnotate) return null
            const resolved = descriptors.get(attachmentId)
            const kind = resolved?.mediaKind ?? classifyPlayableMediaKind({ name: entry.name, mimeType: entry.mimeType })
            if (kind !== 'image') return null
            const cached = bytesCache.get(attachmentId)
            const storedRecord = editRecords.get(attachmentId) ?? null
            const resolveBytes = resolved ? createBytesResolver(resolved, ctx, bytesCache, attachmentId) : undefined
            const inlineContent = cached?.base64 ?? resolved?.inlineBase64 ?? ''
            const mimeType = cached?.mimeType ?? resolved?.mimeType ?? entry.mimeType ?? 'image/png'
            return {
              attachment: {
                id: attachmentId,
                name: resolved?.name ?? entry.name,
                type: 'image',
                size: inlineContent ? base64ByteLength(inlineContent) : (resolved?.byteLength ?? entry.byteLength ?? 0),
                content: inlineContent,
                mimeType,
                preview: inlineContent ? `data:${mimeType};base64,${inlineContent}` : resolved?.displayUrl,
              },
              record: storedRecord,
              pinNumbers: new Set(),
              ...(initialTool ? { initialTool } : {}),
              ...(resolveBytes && !inlineContent
                ? {
                    resolveOriginal: async () => {
                      const bytes = await resolveBytes()
                      return bytes ? { content: bytes.base64, mimeType: bytes.mimeType } : null
                    },
                  }
                : {}),
            }
          },
          saveSession: (result: ImageEditorSaveResult): ImageEditRecord | null | undefined => {
            const annotated = result.ops.length > 0 || result.crop !== null
            const base64 = annotated && result.burned ? result.burned : result.original.content
            const mimeType = annotated && result.burned ? 'image/png' : (result.original.mimeType || 'image/png')
            const byteLength = base64ByteLength(base64)
            if (byteLength > RUNTIME_PROMPT_IMAGE_MAX_BYTES) {
              ctx.addToast({ type: 'error', message: '标注版超过单张图片上限，缩小裁剪范围再试。' })
              return undefined
            }
            const nextRecord: ImageEditRecord | null = annotated
              ? { original: result.original, width: result.width, height: result.height, ops: result.ops, crop: result.crop }
              : null
            pendingSavedById.set(result.attachmentId, {
              mimeType,
              base64,
              byteLength,
              width: result.crop ? Math.round(result.crop.w) : result.width,
              height: result.crop ? Math.round(result.crop.h) : result.height,
              annotated,
              record: toPublicMarkupRecord(nextRecord),
            })
            return nextRecord
          },
          commitSession: (attachmentId, record) => {
            editRecords.set(attachmentId, record)
            const saved = pendingSavedById.get(attachmentId)
            pendingSavedById.delete(attachmentId)
            if (!saved) return
            bytesCache.set(attachmentId, { base64: saved.base64, mimeType: saved.mimeType })
            const updatedDataUrl = `data:${saved.mimeType};base64,${saved.base64}`
            ctx.setSession((current) => {
              if (!current || current.sessionId !== sessionId || current.kind !== 'lightbox') return current
              return {
                ...current,
                items: current.items.map((item) => (
                  item.id === attachmentId
                    ? {
                        ...item,
                        src: updatedDataUrl,
                        mimeType: saved.mimeType,
                        byteLength: saved.byteLength,
                        annotated: saved.annotated,
                      }
                    : item
                )),
              }
            })
            ctx.emitEvent({
              type: 'annotated',
              sessionId,
              itemId: attachmentId,
              ...saved,
            })
          },
        }
      : undefined

    const initialLightboxItems = mediaEntries.map((entry) => buildLightboxItem(entry, descriptors.get(entry.id)))
    ctx.setSession({
      kind: 'lightbox',
      sessionId,
      title: request.title,
      items: initialLightboxItems,
      initialIndex: mappedInitialIndex,
      editorBridge,
      autoEnterEdit: Boolean(request.startInEditMode && initialSourceItem.allowAnnotate && initialResolved.mediaKind === 'image'),
      initialEditTool: request.initialEditTool ? PUBLIC_TO_INTERNAL_TOOL[request.initialEditTool] : undefined,
      onClosed: handleClosed,
    })

    // Lazily resolve sibling media items in the background so multi-image galleries open immediately.
    for (const entry of mediaEntries) {
      if (entry.id === initialSourceItem.id || sceneFormat(entry.name)) continue
      void resolvePreviewDescriptor(entry, ctx).then((resolved) => {
        if (!ctx.isCurrent() || closedEmitted || resolved.externalUrl || !resolved.mediaKind) return
        descriptors.set(entry.id, resolved)
        const updated = buildLightboxItem(entry, resolved)
        ctx.setSession((current) => {
          if (!current || current.sessionId !== sessionId || current.kind !== 'lightbox') return current
          return {
            ...current,
            items: current.items.map((item) => (item.id === entry.id ? updated : item)),
          }
        })
      }).catch(() => { /* Keep failed sibling isolated without disrupting the active item. */ })
    }

    return { ok: true, value: { sessionId, presentation: 'lightbox' } }
  }

  // Non-media document presentation via WorkbenchFilePreviewDialog
  const fileEntries: HbsMediaPreviewItem[] = []
  let mappedInitialFileIndex = 0
  for (let i = 0; i < request.items.length; i += 1) {
    const candidate = request.items[i]!
    if (i === initialIdx) {
      mappedInitialFileIndex = fileEntries.length
      fileEntries.push(candidate)
      continue
    }
    const staticKind = classifyPlayableMediaKind({ name: candidate.name, mimeType: candidate.mimeType })
    if (!staticKind) {
      fileEntries.push(candidate)
    }
  }

  const buildFileItem = (
    entry: HbsMediaPreviewItem,
    resolved?: ResolvedPreviewDescriptor,
  ): WorkbenchFilePreviewItem => ({
    id: entry.id,
    name: resolved?.name ?? entry.name,
    byteLength: resolved?.byteLength ?? entry.byteLength,
    statusBadge: entry.statusBadge,
    attachment: {
      type: 'file',
      name: resolved?.name ?? entry.name,
      mimeType: resolved?.mimeType ?? entry.mimeType ?? 'application/octet-stream',
      ...(resolved?.displayUrl ? { preview: resolved.displayUrl } : {}),
      ...(resolved?.inlineBase64 !== undefined ? { content: resolved.inlineBase64 } : {}),
      ...(resolved?.storedFile ? { storedFile: resolved.storedFile } : {}),
    },
    ...(resolved?.previewSource ? { previewSource: resolved.previewSource } : {}),
    ...(entry.allowQuote
      ? { onQuoteToComposer: () => { ctx.emitEvent({ type: 'quote', sessionId, itemId: entry.id }) } }
      : {}),
    ...(entry.allowRemove
      ? {
          onRemove: () => {
            ctx.setSession((current) => {
              if (!current || current.sessionId !== sessionId || current.kind !== 'file-dialog') return current
              const remaining = current.items.filter((item) => item.id !== entry.id)
              if (remaining.length === 0) return null
              return { ...current, items: remaining }
            })
            ctx.emitEvent({ type: 'remove', sessionId, itemId: entry.id })
          },
        }
      : {}),
  })

  const initialFileItems = fileEntries.map((entry) => buildFileItem(entry, entry.id === initialSourceItem.id ? initialResolved : undefined))
  ctx.setSession({
    kind: 'file-dialog',
    sessionId,
    title: request.title,
    items: initialFileItems,
    initialIndex: mappedInitialFileIndex,
    onClosed: handleClosed,
  })

  for (const entry of fileEntries) {
    if (entry.id === initialSourceItem.id) continue
    void resolvePreviewDescriptor(entry, ctx).then((resolved) => {
      if (!ctx.isCurrent() || closedEmitted || resolved.externalUrl) return
      const updated = buildFileItem(entry, resolved)
      ctx.setSession((current) => {
        if (!current || current.sessionId !== sessionId || current.kind !== 'file-dialog') return current
        return {
          ...current,
          items: current.items.map((item) => (item.id === entry.id ? updated : item)),
        }
      })
    }).catch(() => { /* Keep failed sibling isolated. */ })
  }

  return { ok: true, value: { sessionId, presentation: 'file-dialog' } }
}

export async function handleExtensionMediaPreviewEditImage(
  raw: unknown,
  ctx: ExtensionMediaPreviewHostContext,
  registerCancel: (cancel: () => void) => () => void,
): Promise<ExtensionResult<HbsMediaPreviewEditImageResult>> {
  const access = ctx.document.capabilities?.mediaPreviewV1
  if (access !== 'read-write') {
    return { ok: false, error: { code: 'unavailable', message: 'mediaPreviewV1 read-write access is required.' } }
  }
  const request = parseEditImageRequest(raw, ctx.document.url)
  const resolved = await resolvePreviewDescriptor({ name: request.name, source: request.source }, ctx)
  if (!ctx.isCurrent()) {
    return { ok: false, error: { code: 'unavailable', message: 'Extension app instance retired.' } }
  }
  if (resolved.mediaKind !== 'image') {
    return { ok: false, error: { code: 'unavailable', message: '仅支持对位图图片打开标注编辑。' } }
  }

  const sessionId = crypto.randomUUID()
  const itemId = request.id ?? sessionId
  const bytesCache = new Map<string, { readonly base64: string; readonly mimeType: string }>()
  const resolveBytes = createBytesResolver(resolved, ctx, bytesCache, itemId)
  const initialRecord = toInternalEditRecord(request.editRecord)
  let pendingSaved: HbsImageMarkupSavedPayload | null = null

  return new Promise<ExtensionResult<HbsMediaPreviewEditImageResult>>((resolvePromise) => {
    let settled = false
    const unregisterCancel = registerCancel(() => {
      if (settled) return
      settled = true
      ctx.setSession((current) => (current?.sessionId === sessionId ? null : current))
      resolvePromise({ ok: true, value: { status: 'cancelled' } })
    })

    const finish = (value: HbsMediaPreviewEditImageResult) => {
      if (settled) return
      settled = true
      unregisterCancel()
      ctx.setSession((current) => (current?.sessionId === sessionId ? null : current))
      resolvePromise({ ok: true, value })
    }

    const editorBridge: WorkbenchMediaLightboxEditorBridge = {
      enablePins: false,
      getSession: (attachmentId, initialTool): ImageEditorSession | null => {
        if (attachmentId !== itemId) return null
        const cached = bytesCache.get(itemId)
        const inlineContent = cached?.base64 ?? resolved.inlineBase64 ?? ''
        const mimeType = cached?.mimeType ?? resolved.mimeType ?? 'image/png'
        return {
          attachment: {
            id: itemId,
            name: resolved.name,
            type: 'image',
            size: inlineContent ? base64ByteLength(inlineContent) : (resolved.byteLength ?? 0),
            content: inlineContent,
            mimeType,
            preview: inlineContent ? `data:${mimeType};base64,${inlineContent}` : resolved.displayUrl,
          },
          record: initialRecord,
          pinNumbers: new Set(),
          ...(initialTool ? { initialTool } : {}),
          ...(resolveBytes && !inlineContent
            ? {
                resolveOriginal: async () => {
                  const bytes = await resolveBytes()
                  return bytes ? { content: bytes.base64, mimeType: bytes.mimeType } : null
                },
              }
            : {}),
        }
      },
      saveSession: (result: ImageEditorSaveResult): ImageEditRecord | null | undefined => {
        const annotated = result.ops.length > 0 || result.crop !== null
        const base64 = annotated && result.burned ? result.burned : result.original.content
        const mimeType = annotated && result.burned ? 'image/png' : (result.original.mimeType || 'image/png')
        const byteLength = base64ByteLength(base64)
        if (byteLength > RUNTIME_PROMPT_IMAGE_MAX_BYTES) {
          ctx.addToast({ type: 'error', message: '标注版超过单张图片上限，缩小裁剪范围再试。' })
          return undefined
        }
        const nextRecord: ImageEditRecord | null = annotated
          ? { original: result.original, width: result.width, height: result.height, ops: result.ops, crop: result.crop }
          : null
        pendingSaved = {
          mimeType,
          base64,
          byteLength,
          width: result.crop ? Math.round(result.crop.w) : result.width,
          height: result.crop ? Math.round(result.crop.h) : result.height,
          annotated,
          record: toPublicMarkupRecord(nextRecord),
        }
        return nextRecord
      },
      commitSession: () => {
        if (pendingSaved) {
          const saved = pendingSaved
          pendingSaved = null
          finish({ status: 'saved', ...saved })
        }
      },
    }

    const item: WorkbenchMediaLightboxItem = {
      id: itemId,
      kind: 'image',
      name: resolved.name,
      src: resolved.displayUrl,
      mimeType: resolved.mimeType,
      byteLength: resolved.byteLength,
      annotated: Boolean(initialRecord && (initialRecord.ops.length > 0 || initialRecord.crop !== null)),
      resolveBytes,
    }

    ctx.setSession({
      kind: 'lightbox',
      sessionId,
      title: request.title,
      items: [item],
      initialIndex: 0,
      editorBridge,
      autoEnterEdit: true,
      initialEditTool: request.initialTool ? PUBLIC_TO_INTERNAL_TOOL[request.initialTool] : undefined,
      closeOnSave: true,
      onClosed: () => finish({ status: 'cancelled' }),
    })
  })
}

export function buildLegacyAssistantAttachmentPreview(input: {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly url: string
  readonly posterUrl?: string
  readonly content?: string
  readonly storedFile?: ChatStoredFile
  readonly byteLength?: number
  readonly ctx: ExtensionMediaPreviewHostContext
}): HostExtensionMediaPreviewSession {
  const sessionId = crypto.randomUUID()
  const mimeType = normalizeMediaMimeType(input.mimeType) || 'application/octet-stream'
  const mediaKind = classifyPlayableMediaKind({ name: input.name, mimeType })
  const onClosed = () => {
    input.ctx.setSession((current) => (current?.sessionId === sessionId ? null : current))
  }

  if (mediaKind) {
    const previewSource: ChatAttachmentPreviewSource | undefined = input.storedFile
      ? { draftStoredFile: input.storedFile, name: input.name, mimeType }
      : input.content
        ? { draftInlineContent: input.content, name: input.name, mimeType }
        : undefined
    const cache = new Map<string, { readonly base64: string; readonly mimeType: string }>()
    const descriptor: ResolvedPreviewDescriptor = {
      name: input.name,
      mimeType,
      byteLength: input.byteLength ?? input.storedFile?.byteLength,
      mediaKind,
      displayUrl: input.url,
      ...(input.posterUrl ? { posterUrl: input.posterUrl } : {}),
      ...(parseWorkbenchMediaUrl(input.url) ? { resourceUrl: input.url } : {}),
      ...(input.content ? { inlineBase64: input.content } : {}),
      ...(input.storedFile ? { storedFile: input.storedFile } : {}),
      ...(previewSource ? { previewSource } : {}),
    }
    return {
      kind: 'lightbox',
      sessionId,
      items: [{
        id: input.id,
        kind: mediaKind,
        name: input.name,
        src: input.url,
        ...(input.posterUrl ? { posterUrl: input.posterUrl } : {}),
        mimeType,
        byteLength: descriptor.byteLength,
        storedSource: input.storedFile ? previewSource : undefined,
        resolveBytes: createBytesResolver(descriptor, input.ctx, cache, input.id),
      }],
      initialIndex: 0,
      onClosed,
    }
  }

  const previewSource: ChatAttachmentPreviewSource | undefined = input.storedFile
    ? { draftStoredFile: input.storedFile, name: input.name, mimeType }
    : input.content
      ? { draftInlineContent: input.content, name: input.name, mimeType }
      : undefined
  return {
    kind: 'file-dialog',
    sessionId,
    items: [{
      id: input.id,
      name: input.name,
      byteLength: input.byteLength ?? input.storedFile?.byteLength,
      attachment: {
        type: 'file',
        name: input.name,
        mimeType,
        preview: input.url,
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.storedFile ? { storedFile: input.storedFile } : {}),
      },
      ...(previewSource ? { previewSource } : {}),
    }],
    initialIndex: 0,
    onClosed,
  }
}
