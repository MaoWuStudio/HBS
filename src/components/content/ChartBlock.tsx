// SPDX-License-Identifier: MPL-2.0
import { createContext, lazy, Suspense, useMemo } from 'react'
import { parseHbsChart } from '@hongbaoshu/frontend-api/plugin'
import { useI18n } from '@/i18n/I18nProvider'
import { CodeBlock } from './CodeBlock'

export const ChartQuoteContext = createContext<((text: string) => void) | null>(null)
const ChartView = lazy(() => import('./ChartView'))

export function ChartBlock({ text }: { text: string }) {
  const { t } = useI18n()
  const spec = useMemo(() => {
    try { return parseHbsChart(text) } catch { return null }
  }, [text])
  if (!spec) return <figure className="hbs-mermaid">
    <p role="status">{t('content.diagram.unavailable')}</p>
    <CodeBlock language="chart" text={text} />
  </figure>
  return <Suspense fallback={<p role="status">{t('content.diagram.rendering')}</p>}>
    <ChartView spec={spec} source={text} />
  </Suspense>
}
