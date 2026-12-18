// SPDX-License-Identifier: MPL-2.0
import type { ChatWebReferenceSource } from '../chat/chatReferenceSource'
import type { ChatUserTurnDraftAttachment } from '../chat/chatUserTurnDraft'
import type { DocumentAnnotationRecord } from '../documents/documentAnnotations'

export type BrowserReviewMode = 'browse' | 'inspect' | 'annotate' | 'region'
export interface BrowserReviewElement {
  tagName: string
  role: string
  name: string
  focusable: boolean
}
export interface BrowserReviewCapture {
  id: string
  tabId: string
  source: ChatWebReferenceSource
  kind: 'element' | 'selection' | 'region' | 'viewport'
  text: string
  element?: BrowserReviewElement
  screenshot?: ChatUserTurnDraftAttachment
  /** Current viewport retained only for rendering a native-page popover backdrop. */
  pagePreview?: string
  pagePreviewSize?: { width: number; height: number }
  /** Selected geometry in the native preview's DIP coordinate space. */
  previewRect?: { x: number; y: number; width: number; height: number }
  purpose: 'reference' | 'annotation'
}
export interface BrowserAnnotationRecord extends DocumentAnnotationRecord {
  source: ChatWebReferenceSource
  element?: BrowserReviewElement
}
export interface BrowserReviewState {
  tabId: string | null
  revision: number
  mode: BrowserReviewMode
  capture: BrowserReviewCapture | null
  annotations: BrowserAnnotationRecord[]
  selectedAnnotationId: string | null
  error: string | null
}
export type BrowserAnnotationMutation =
  | { action: 'create'; captureId: string; note: string; attachments?: ChatUserTurnDraftAttachment[]; attachmentDraftIds?: string[] }
  | { action: 'update'; annotationId: string; note: string; attachments?: ChatUserTurnDraftAttachment[]; attachmentDraftIds?: string[]; removeAttachmentIds?: string[] }
  | { action: 'reply'; annotationId: string; note: string; attachments?: ChatUserTurnDraftAttachment[]; attachmentDraftIds?: string[] }
  | { action: 'resolve'; annotationId: string; resolved: boolean }
  | { action: 'delete'; annotationId: string }
export interface BrowserReviewApi {
  browserWorkbenchGetReview(input?: { tabId?: string }): Promise<BrowserReviewState>
  browserWorkbenchSetReviewMode(input: { tabId: string; mode: BrowserReviewMode }): Promise<BrowserReviewState>
  browserWorkbenchCaptureReview(input: { tabId: string; kind: 'selection' | 'viewport' }): Promise<BrowserReviewState>
  browserWorkbenchMutateAnnotation(input: { tabId: string; mutation: BrowserAnnotationMutation }): Promise<BrowserReviewState>
  browserWorkbenchReadAnnotationAttachment(input: { annotationId: string; attachmentId: string }): Promise<ChatUserTurnDraftAttachment>
  onBrowserWorkbenchReviewChanged(callback: (state: BrowserReviewState) => void): () => void
}
