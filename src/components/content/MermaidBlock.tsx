// SPDX-License-Identifier: MPL-2.0
import { useContext, useEffect, useRef, useState } from 'react'
import { ThemeContext } from '@/theme/ThemeProvider'
import { useI18n } from '@/i18n/I18nProvider'
import { renderMermaidDiagram } from '@/features/content/mermaidRenderer'
import { FigureActions } from './FigureActions'
import { CodeBlock } from './CodeBlock'
import { CopyButton } from '@/components/ui/CopyButton'
import './MermaidBlock.css'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'

export function MermaidBlock({ text }: { text: string }) {
  const { t } = useI18n()
  const box = useRef<HTMLElement>(null)
  const dark = useContext(ThemeContext)?.resolvedThemePreset === 'dark'
  const [result, setResult] = useState<{ source: string; svg?: string; error?: string }>()
  const [fit, setFit] = useMessagePresentationState('diagram-fit', true)
  const [sourceOpen, setSourceOpen] = useMessagePresentationState('diagram-source', false)
  useEffect(() => {
    let current = true
    const timer = window.setTimeout(() => {
      void renderMermaidDiagram(text, dark).then(svg => {
        if (current) setResult({ source: text, svg })
      }, error => {
        if (current) setResult({ source: text, error: error instanceof Error ? error.message : String(error) })
      })
    }, 180)
    return () => { current = false; window.clearTimeout(timer) }
  }, [text, dark])
  const active = result?.source === text ? result : undefined
  useEffect(() => { if (active?.error) setSourceOpen(true) }, [active?.error, setSourceOpen])
  return <figure ref={box} className="hbs-mermaid" data-fit={fit} aria-label={t('content.diagram.label')}>
    <div className="hbs-mermaid__header">
      <span>Mermaid</span>
      <button type="button" aria-pressed={!fit} onClick={() => setFit(!fit)}>{fit ? t('content.diagram.actualSize') : t('content.diagram.fit')}</button>
      <CopyButton text={text} />
      {active?.svg && <div className="hbs-mermaid__actions">
        <FigureActions owner={box} source={text} format="SVG" read={() => active.svg!} />
      </div>}
    </div>
    {active?.svg ? <div className="hbs-mermaid__viewport"><img alt={t('content.diagram.label')} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(active.svg)}`} /></div>
      : <p role="status">{active?.error ? t('content.diagram.unavailable') : t('content.diagram.rendering')}</p>}
    <details open={sourceOpen} onToggle={event => setSourceOpen(event.currentTarget.open)}><summary>{t('content.diagram.source')}</summary><CodeBlock text={text} language="mermaid" />{active?.error && <pre className="hbs-mermaid__error">{active.error}</pre>}</details>
  </figure>
}
