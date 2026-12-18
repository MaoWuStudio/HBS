// SPDX-License-Identifier: MPL-2.0
import { lineTrendChart } from './lineTrendChart.ts'
import { barBenchmarkCompare } from './barBenchmarkCompare.ts'
import { quoteHighlightDoc } from './quoteHighlightDoc.ts'
import { timelineMilestones } from './timelineMilestones.ts'
import { lowerThirdBadge } from './lowerThirdBadge.ts'
import { keyQuoteCallout } from './keyQuoteCallout.ts'

export const builtinTemplates = new Map(
  [lineTrendChart, barBenchmarkCompare, quoteHighlightDoc, timelineMilestones, lowerThirdBadge, keyQuoteCallout].map(
    (card) => [card.schema.templateId, card] as const,
  ),
)
