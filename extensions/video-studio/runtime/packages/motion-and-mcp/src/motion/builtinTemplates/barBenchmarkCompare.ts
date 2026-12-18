// SPDX-License-Identifier: MPL-2.0
import { template, textField } from './template.ts'
export const barBenchmarkCompare = template(
  'bar-benchmark-compare',
  '横向跑分对比',
  [
    textField('title', '主标题', '4K 原生光追 · 平均帧率'),
    textField('sub', '副标题', '同场景 · 同驱动 · 三次取均值'),
    {
      key: 'rows',
      label: '数据表',
      type: 'table',
      columns: [
        { key: 'label', label: '型号', kind: 'text' },
        { key: 'v', label: '数值', kind: 'number' },
      ],
      default: [
        { label: '新一代旗舰', v: 118.4 },
        { label: '上代旗舰', v: 92.2 },
        { label: '竞品旗舰', v: 85.6 },
      ],
    },
    textField('unit', '单位', 'FPS'),
  ],
  `
    heading(p)
    const max = p.rows.reduce((largest, row) => Math.max(largest, row.v), 1)
    const h = 260 / Math.max(1, p.rows.length)
    p.rows.forEach((r, i) => {
      const y = 157 + i * h
      label(50, y + 25, r.label, 23)
      const w = 485 * Math.max(0, r.v / max) * t
      node('rect', {
        x: 220,
        y,
        width: w,
        height: Math.min(40, h * 0.6),
        rx: 4,
        fill: i ? 'var(--motion-muted)' : 'var(--motion-primary)',
      })
      label(235 + w, y + 26, (r.v * t).toFixed(1) + ' ' + p.unit, 20)
    })
    if (p.rows.length > 1 && p.rows[1].v > 0)
      label(
        50,
        488,
        '相较' + p.rows[1].label + '  ' + ((p.rows[0].v / p.rows[1].v - 1) * 100).toFixed(1) + '%',
        24,
        'accent',
      )
  `,
)
