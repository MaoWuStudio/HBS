// SPDX-License-Identifier: MPL-2.0
import { template, textField } from './template.ts'
export const quoteHighlightDoc = template(
  'quote-highlight-doc',
  '报道荧光笔推镜',
  [
    textField('title', '报道标题', '供应链扩产仍需两个季度'),
    textField('outlet', '刊物', '环球财经周刊 · 2026-12-05'),
    textField('source', '信源', '信源：环球财经周刊 · 第 3 段'),
    {
      key: 'paras',
      label: '报道段落',
      type: 'table',
      columns: [{ key: 'text', label: '正文', kind: 'text' }],
      default: [
        { text: '多家上游厂商在本周的投资者会议上确认，先进封装产线的扩产节奏仍然受限于设备交付周期。' },
        { text: '分析人士指出，头部云厂商的资本开支在四季度维持高位，但消费级显卡的出货并未同步放量。' },
        { text: '供应链产能爬坡仍需两个季度，价格拐点或在明年年中出现。' },
        { text: '与此同时，部分渠道商开始下调高端型号的备货预期，以应对库存周转压力。' },
        { text: '报告认为，明年上半年的关键变量是新一代封装良率与数据中心订单的持续性。' },
      ],
    },
    { key: 'hl', label: '高亮段落（从 0 起）', type: 'number', min: 0, max: Number.MAX_SAFE_INTEGER, default: 2 },
    { key: 'hlW', label: '高亮宽度', type: 'range', min: 0, max: 100, default: 100 },
    { key: 'zoomTo', label: '推镜倍率', type: 'range', min: 1, max: 3, default: 1.16 },
  ],
  `
    const z = 1 + (p.zoomTo - 1) * t
    stage.setAttribute('viewBox', [480 * (1 - 1 / z), 270 * (1 - 1 / z), 960 / z, 540 / z].join(' '))
    label(65, 74, p.outlet, 17, 'accent')
    label(65, 133, p.title, 36)
    const step = Math.min(60, 260 / Math.max(1, p.paras.length))
    p.paras.forEach((r, i) => {
      const y = 189 + i * step
      if (i === p.hl)
        node('rect', {
          x: 62,
          y: y - 19,
          width: ((820 * p.hlW) / 100) * t,
          height: 28,
          fill: 'var(--motion-primary)',
          opacity: 0.34,
        })
      const line = label(65, y, r.text, 19)
      if (r.text.length > 40) {
        line.setAttribute('textLength', 815)
        line.setAttribute('lengthAdjust', 'spacingAndGlyphs')
      }
    })
    label(65, 465, p.source, 17, 'muted')
  `,
)
