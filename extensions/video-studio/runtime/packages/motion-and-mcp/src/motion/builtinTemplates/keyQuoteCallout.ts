// SPDX-License-Identifier: MPL-2.0
import { template, textField } from './template.ts'
export const keyQuoteCallout = template(
  'key-quote-callout',
  '金句高亮',
  [textField('quote', '金句', '每一帧都值得被看见。'), textField('author', '署名', '制作手记')],
  `
    const y = 264 + (1 - t) * (1 - t) * 65
    label(65, y - 80, '“', 78, 'accent')
    node('rect', { x: 65, y: y + 17, width: 810 * t, height: 5, fill: 'var(--motion-primary)' })
    const line = label(65, y, p.quote, 48)
    if (p.quote.length > 16) {
      line.setAttribute('textLength', 810)
      line.setAttribute('lengthAdjust', 'spacingAndGlyphs')
    }
    label(68, y + 88, p.author, 23, 'muted')
  `,
)
