// SPDX-License-Identifier: MPL-2.0
import type { WebContents } from 'electron'
import type { AppearanceBootstrap } from '@shared/app/productBootstrap'

/** Native page zoom scales all original pixel geometry, including typography and controls. */
export function applyMainAppearance(contents: Pick<WebContents, 'isDestroyed' | 'getZoomFactor' | 'setZoomFactor'> | undefined, appearance: AppearanceBootstrap, displayScale = 1) {
  if (!contents || contents.isDestroyed()) return
  const factor = appearance.fontScale * displayScale / 100
  if (contents.getZoomFactor() !== factor) contents.setZoomFactor(factor)
}
