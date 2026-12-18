// SPDX-License-Identifier: MPL-2.0
import { template, textField } from './template.ts'
export const lineTrendChart = template(
  'line-trend-chart',
  '暗金双折线',
  [
    textField('title', '主标题', '利率与算力成本 · 双曲线'),
    textField('sub', '副标题', '数据中心算力成本指数 vs 政策利率指数（季度）'),
    {
      key: 'rows',
      label: '数据表',
      type: 'table',
      columns: [
        { key: 'label', label: '季度', kind: 'text' },
        { key: 'v', label: '算力', kind: 'number' },
        { key: 'v2', label: '利率', kind: 'number' },
      ],
      default: [
        { label: '2025 Q4', v: 82, v2: 71 },
        { label: '2026 Q1', v: 94, v2: 74 },
        { label: '2026 Q2', v: 108, v2: 76 },
        { label: '2026 Q4', v: 126, v2: 79 },
      ],
    },
    textField('source', '信源标注', '信源：鸿宝书研究台 · 季度模拟数据'),
  ],
  `
    heading(p)
    let min = 0,
      max = 1
    for (const row of p.rows) {
      min = Math.min(min, row.v, row.v2)
      max = Math.max(max, row.v, row.v2)
    }
    const x = (i) => 88 + (i * 785) / Math.max(1, p.rows.length - 1),
      y = (v) => 393 - ((v - min) / (max - min)) * 235
    for (let i = 0; i <= 4; i++) {
      const level = min + ((max - min) * i) / 4
      node('line', { x1: 80, x2: 870, y1: y(level), y2: y(level), stroke: 'var(--motion-border)' })
      label(29, y(level) + 4, Math.round(level), 15, 'muted')
    }
    for (const [key, color] of [
      ['v', 'var(--motion-primary)'],
      ['v2', 'var(--motion-muted)'],
    ]) {
      const points = p.rows.map((r, i) => x(i) + ',' + y(r[key] * t)).join(' ')
      node('polyline', { points, stroke: color, 'stroke-width': 4, fill: 'none' })
      p.rows.forEach((r, i) => node('circle', { cx: x(i), cy: y(r[key] * t), r: 5, fill: color }))
    }
    p.rows.forEach((r, i) => label(x(i) - 27, 430, r.label, 16, 'muted'))
    label(50, 501, p.source, 17, 'muted')
  `,
)
