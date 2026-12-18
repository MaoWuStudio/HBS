// SPDX-License-Identifier: MPL-2.0
import { template, textField } from './template.ts'
export const lowerThirdBadge = template(
  'lower-third-badge',
  '人物角标',
  [textField('name', '姓名', '林遥'), textField('role', '身份', '现场记者'), textField('source', '信源', '研究工作室')],
  `
    const x = 42 - (1 - t) * (1 - t) * 400
    node('rect', { x, y: 366, width: 438, height: 135, rx: 10, fill: 'var(--motion-surface)' })
    node('rect', { x, y: 380, width: 6, height: 104, fill: 'var(--motion-primary)' })
    label(x + 26, 419, p.name, 34)
    label(x + 155, 419, p.role, 21, 'accent')
    label(x + 26, 470, p.source, 19, 'muted')
  `,
  true,
)
