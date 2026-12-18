// SPDX-License-Identifier: MPL-2.0
import { template, textField } from './template.ts'
export const timelineMilestones = template(
  'timeline-milestones',
  '时间轴里程碑',
  [
    textField('title', '主标题', '交付进度'),
    {
      key: 'rows',
      type: 'table',
      label: '里程碑',
      columns: [
        { key: 'date', label: '日期', kind: 'text' },
        { key: 'label', label: '事件', kind: 'text' },
      ],
      default: [
        { date: '01', label: '立项' },
        { date: '02', label: '制作' },
        { date: '03', label: '交付' },
      ],
    },
  ],
  `
    heading(p)
    node('line', { x1: 90, x2: 870, y1: 259, y2: 259, stroke: 'var(--motion-border)', 'stroke-width': 4 })
    node('line', {
      x1: 90,
      x2: 90 + 780 * t,
      y1: 259,
      y2: 259,
      stroke: 'var(--motion-primary)',
      'stroke-width': 5,
    })
    p.rows.forEach((r, i) => {
      const f = i / Math.max(1, p.rows.length - 1),
        x = 90 + 780 * f
      node('circle', {
        cx: x,
        cy: 259,
        r: 10,
        fill: f <= t ? 'var(--motion-primary)' : 'var(--motion-muted)',
      })
      label(x - 17, 220, r.date, 20, 'muted')
      label(x - 22, 321, r.label, 25)
    })
  `,
)
