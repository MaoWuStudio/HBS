// SPDX-License-Identifier: MPL-2.0
export type {
  HbsBrowserState as BrowserWorkbenchState, HbsBrowserBounds as BrowserWorkbenchBounds,
  HbsBrowserPreferences as BrowserUserPreferences, HbsBrowserDevServer as BrowserDevServer,
  HbsBrowserReview as BrowserReviewState, HbsBrowserReviewMode as BrowserReviewMode,
  HbsBrowserCapture as BrowserReviewCapture, HbsBrowserAnnotation as BrowserAnnotationRecord,
  HbsBrowserAnnotationMutation as BrowserAnnotationMutation,
  HbsBrowserAttachment as ChatUserTurnDraftAttachment, HbsBrowserAnnotationAttachment as DocumentAnnotationAttachment,
} from '@hongbaoshu/frontend-api/plugin'
export interface BrowserDevServerStartResult { terminalId: string }
