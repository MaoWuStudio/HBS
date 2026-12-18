// SPDX-License-Identifier: MPL-2.0
import type {
  ChatAttachment,
  ChatMessage,
  SessionInfo,
} from './workbenchMessageProtocol'
import type { SessionHistoryRewindStatus } from './chatHistoryRewind'

export const SESSION_MESSAGE_PAGE_LOAD_CHANNEL = 'session:messages:page' as const
export const SESSION_IMAGE_PREVIEWS_CHANNEL = 'session:messages:image-previews' as const

export interface SessionImageDescriptor {
  index: number
  name: string
  digest: string
  byteLength: number
  mimeType: string
  width?: number
  height?: number
}

export interface SessionImagePreview extends SessionImageDescriptor {
  src: string
  thumbnailSrc: string
}

/** One bounded transcript window shared by Main and Renderer history reads. */
export const RENDERER_MESSAGE_PAGE_SIZE = 64

/** The current conversation plus four recently used settled conversations. */
export const RENDERER_MESSAGE_CACHE_SESSION_LIMIT = 5

/** Durable attachment projection. Preview URLs are reconstructed in Renderer. */
export type RendererHistoryAttachment = Omit<ChatAttachment, 'preview'>

/** Product history row; SQLite encoding and Main-only prompt fields never cross IPC. */
export type RendererHistoryMessage = Omit<
  ChatMessage,
  'agentId' | 'attachments' | 'images' | 'isComplete'
> & {
  isComplete: boolean
  attachments?: RendererHistoryAttachment[]
}

export interface RendererMessagePageRequest {
  sessionId: string
  limit?: number
  beforeMessageId?: string | null
  afterMessageId?: string
  aroundMessageId?: string
  includeAssistantImageContent?: boolean
  deferLargeToolResults?: boolean
}

export interface RendererMessagePage {
  messages: RendererHistoryMessage[]
  hasMore: boolean
  /** True when the selected window ends before the newest visible message. */
  hasNewer?: boolean
  historyRevision: number
  firstHistorySequence: number | null
  lastHistorySequence: number | null
  /** Host-authoritative edit rewind state from the same history read. */
  rewindStatus?: SessionHistoryRewindStatus
}

export interface RendererSessionHistoryMutationResult {
  sessionId: string
  messageCount: number
  historyRevision: number
  messagePage: RendererMessagePage
}

export interface RendererSessionHistoryMutationWithSessionResult
  extends RendererSessionHistoryMutationResult {
  session: SessionInfo
}

export interface RendererSessionHistoryReplayUser {
  id: string
  content: string
  modelContent?: string
  attachments?: RendererHistoryAttachment[]
}

export interface RendererSessionHistoryTruncateResult
  extends RendererSessionHistoryMutationResult {
  replayUser?: RendererSessionHistoryReplayUser
}

export interface RendererSessionHistoryBranchResult
  extends RendererSessionHistoryMutationWithSessionResult {
  sourceSessionId: string
  throughMessageId: string
}
