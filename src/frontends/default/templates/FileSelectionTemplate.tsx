// SPDX-License-Identifier: MPL-2.0
/** Source subtree: Files 页「选区浮出工具条」, directly extracted from FilesPageTemplate (鸿宝书 全功能母版.dc.html). Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import type { CSSProperties } from 'react'
import type { FilesPageTemplateValues } from './FilesPageTemplate'
import './FilesPageTemplate.css'
export function FileSelectionTemplate({values}: {values: Pick<FilesPageTemplateValues, 'metaIndent' | 'bubbleTop' | 'bubbleBottom' | 'selBarLabel' | 'wideCode' | 'addSelToCtx' | 'selBtnText' | 'codeAnnoOpen' | 'annoBtnText' | 'askSelToAI'>}) {
  const uiText = usePrototypeText(); return <><div data-screen-label="选区浮出工具条" style={{
                    "position": "absolute",
                    "zIndex": "6",
                    "left": values.metaIndent,
                    "top": values.bubbleTop,
                    "bottom": values.bubbleBottom,
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "9px",
                    "height": "30px",
                    "padding": "0 8px",
                    "borderRadius": "8px",
                    "background": "var(--surface-elevated)",
                    "border": "1px solid var(--border-subtle)",
                    "boxShadow": "var(--shadow)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    <span style={{
                      "fontSize": "11.5px",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      {uiText("已选 ") + (values.selBarLabel ?? '')}
                    </span>
                    {Boolean(values.wideCode) && <>
                      <span style={{
                        "width": "1px",
                        "height": "16px",
                        "background": "var(--border-subtle)"
                      } as CSSProperties} />
                    </>}
                    <button type="button" onClick={values.addSelToCtx} className={["hbs-filespage-10"].filter(Boolean).join(' ')} style={{
                      "height": "22px",
                      "padding": "0 9px",
                      "borderRadius": "6px",
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "5px",
                      "cursor": "pointer",
                      "background": "var(--accent)",
                      "color": "var(--accent-contrast)",
                      "fontSize": "11.5px",
                      "fontWeight": "500"
                    } as CSSProperties}>
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                        <path d="M9 10h6" />
                        <path d="M12 7v6" />
                      </svg>
                      <span>
                        {values.selBtnText}
                      </span>
                    </button>
                    <button type="button" onClick={values.codeAnnoOpen} className={["hbs-filespage-11"].filter(Boolean).join(' ')} style={{
                      "height": "22px",
                      "padding": "0 8px",
                      "borderRadius": "6px",
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "5px",
                      "cursor": "pointer",
                      "color": "var(--text-secondary)",
                      "fontSize": "11.5px"
                    } as CSSProperties}>
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                        <path d="M8 9h8M8 13h5" />
                      </svg>
                      <span>
                        {values.annoBtnText}
                      </span>
                    </button>
                    {Boolean(values.wideCode) && <>
                      <button type="button" onClick={values.askSelToAI} className={["hbs-filespage-12"].filter(Boolean).join(' ')} style={{
                        "height": "22px",
                        "padding": "0 7px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "cursor": "pointer",
                        "color": "var(--text-secondary)",
                        "fontSize": "11.5px"
                      } as CSSProperties}>
                        {uiText("向 AI 提问")}
                      </button>
                    </>}
                  </div></> }
