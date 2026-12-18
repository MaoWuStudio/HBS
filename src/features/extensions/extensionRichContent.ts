// SPDX-License-Identifier: MPL-2.0
import { parseHbsChart, type HbsRichBlockImage } from '@hongbaoshu/frontend-api/plugin'
import { renderMermaidDiagram } from '@/features/content/mermaidRenderer'

/** Stateless, offline rendering only. Never interpret the result as document markup. */
export async function renderExtensionBlock(language: unknown, source: unknown): Promise<HbsRichBlockImage> {
  if (typeof source !== 'string' || !source.trim()) throw new TypeError('Invalid block source')
  let svg: string
  let label: string
  if (language === 'mermaid') {
    svg = await renderMermaidDiagram(source, document.documentElement.dataset.themePreset === 'dark')
    label = 'Mermaid'
  } else if (language === 'chart') {
    const spec = parseHbsChart(source)
    const { renderChartSnapshot } = await import('@/features/content/chartRenderer')
    svg = renderChartSnapshot(spec)
    label = spec.title || spec.type
  } else throw new TypeError('Unsupported rich block')
  return { mediaType: 'image/svg+xml', label, dataUrl: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) }
}
