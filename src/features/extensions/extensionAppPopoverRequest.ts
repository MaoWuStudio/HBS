// SPDX-License-Identifier: MPL-2.0
import type { ExtensionWidgetContribution } from '@shared/extensions/extensionContracts'
import type { PopupAnchorRect } from '@shared/ui/popupPlacement'

/** Renderer-only request. The anchor and workspace selector never cross the frame bridge. */
interface ExtensionAppPopoverRequest {
  extensionId: string
  appId: string
  width?: number
  height?: number
  anchor?: HTMLElement | null
  hostBinding?: ExtensionWidgetContribution['hostBinding']
  sessionId?: string | null
  workspaceId?: string | null
  modelId?: string
  workspacePath?: string | null
  draftScope?: 'main' | 'side'
}

const requests = new EventTarget()
export type AnchoredExtensionAppRequest = ExtensionAppPopoverRequest & { anchorRect?: PopupAnchorRect }

export function requestExtensionAppPopover(input: ExtensionAppPopoverRequest) {
  const anchorRect = input.anchor?.getBoundingClientRect()
  requests.dispatchEvent(new CustomEvent<AnchoredExtensionAppRequest>('open', { detail: { ...input, anchorRect } }))
}

export function onExtensionAppPopoverRequest(listener: (input: AnchoredExtensionAppRequest) => void) {
  const open = (event: Event) => listener((event as CustomEvent<AnchoredExtensionAppRequest>).detail)
  requests.addEventListener('open', open)
  return () => requests.removeEventListener('open', open)
}
