// SPDX-License-Identifier: MPL-2.0
/** Direct source subtree from 鸿宝书 全功能母版.dc.html: 悬浮会话·最小化. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import type { CSSProperties } from 'react'
import type * as React from 'react'
import './WorkbenchMinimizedTemplate.css'
export interface WorkbenchMinimizedTemplateValues { floatRestore?: React.EventHandler<React.SyntheticEvent<HTMLElement>>; bindShort?: React.ReactNode }
export function WorkbenchMinimizedTemplate({values,slots={}}:{values:WorkbenchMinimizedTemplateValues; slots?:Record<string, never>}) { return <><button type="button" onClick={values.floatRestore} data-screen-label="悬浮会话·最小化" className={["hbs-master-215"].filter(Boolean).join(' ')} style={{
            "position": "fixed",
            "right": "20px",
            "bottom": "20px",
            "display": "flex",
            "alignItems": "center",
            "gap": "8px",
            "height": "36px",
            "padding": "0 14px",
            "borderRadius": "10px",
            "background": "var(--surface-elevated)",
            "border": "1px solid var(--border-subtle)",
            "boxShadow": "var(--shadow-pop)",
            "cursor": "pointer",
            "zIndex": "90"
          } as CSSProperties}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
            <span style={{
              "fontSize": "12px",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {values.bindShort}
            </span>
            <span style={{
              "width": "6px",
              "height": "6px",
              "borderRadius": "50%",
              "background": "var(--success)"
            } as CSSProperties} />
          </button></> }
