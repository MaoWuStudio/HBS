// SPDX-License-Identifier: MPL-2.0
import type { BrowserDebugger } from './browser-debugger'
import type { BrowserWorkbenchBounds } from '@shared/browser/browserWorkbench'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Playwright boxes, including iframe targets, are relative to the top-level viewport in CSS pixels. */
export function visibleScreenshotRegion(box: BrowserWorkbenchBounds, width: number, height: number) {
  const x = Math.max(0, box.x), y = Math.max(0, box.y)
  const right = Math.min(width, box.x + box.width), bottom = Math.min(height, box.y + box.height)
  if (right <= x || bottom <= y) throw new Error('browser_action_target_outside_viewport')
  return { x, y, width: right - x, height: bottom - y }
}

/** Captures the complete scrollable page; native Chromium owns image allocation and encoding. */
export async function captureBrowserFullPage(debuggerOwner: BrowserDebugger, options: { assertCurrent: () => void }): Promise<Buffer> {
  options.assertCurrent()
  const lease = await debuggerOwner.acquire()
  try {
    options.assertCurrent()
    const metrics = record(await lease.send('Page.getLayoutMetrics'))
    options.assertCurrent()
    const content = record(metrics.cssContentSize ?? metrics.contentSize)
    if (![content.x, content.y, content.width, content.height].every((value) => typeof value === 'number' && Number.isFinite(value)) || Number(content.width) <= 0 || Number(content.height) <= 0) throw new Error('browser_page_geometry_unavailable')
    const screenshot = record(await lease.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: true, clip: { x: content.x, y: content.y, width: content.width, height: content.height, scale: 1 } }))
    options.assertCurrent()
    if (typeof screenshot.data !== 'string' || !screenshot.data) throw new Error('browser_capture_image_empty')
    return Buffer.from(screenshot.data, 'base64')
  } finally { await lease.release() }
}
