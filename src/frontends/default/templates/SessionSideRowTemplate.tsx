// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html 侧栏侧边会话行. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { type CSSProperties } from 'react';
import type * as React from 'react';
import './SessionSideRowTemplate.css';
export type SessionSideRowTemplateValues = {
  "ss"?: {
    "id"?: string | number;
    "bg"?: string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "onKeyDown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "title"?: React.ReactNode;
    "activity"?: React.ReactNode;
    "archiveLabel"?: string;
    "archive"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "more"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "tipSessOps"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
};
export function SessionSideRowTemplate({values}: {values: SessionSideRowTemplateValues}) {
  const uiText = usePrototypeText();
  return <>
    <div role="button" tabIndex={0} data-sess-id={values.ss?.id} data-sess-side="1" onClick={values.ss?.click} onKeyDown={values.ss?.onKeyDown} onMouseEnter={values.ss?.enter} onMouseLeave={values.ss?.leave} className={["hbs-block", "hbs-sessionsiderow-1"].filter(Boolean).join(' ')} style={{
      "display": "flex",
      "position": "relative",
      "alignItems": "center",
      "gap": "6px",
      "height": "27px",
      "padding": "0 8px 0 16px",
      "borderRadius": "8px",
      "cursor": "pointer",
      "background": values.ss?.bg
    } as CSSProperties}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
        "flex": "none"
      } as CSSProperties}>
        <path d="M6 3v10a3 3 0 0 0 3 3h9" />
        <path d="M15 13l3 3-3 3" />
      </svg>
      {values.ss?.activity}
      <span className="hbs-session-title" style={{
        "flex": "1",
        "minWidth": "0",
        "overflow": "hidden",
        "textOverflow": "ellipsis",
        "whiteSpace": "nowrap",
        "fontSize": "12px",
        "color": "var(--text-secondary)"
      } as CSSProperties}>
        {values.ss?.title}
      </span>
      <div className="hbs-handle hbs-session-actions" style={{
        "position": "absolute",
        "right": "8px",
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "2px"
      } as CSSProperties}>
      <button type="button" aria-label={values.ss?.archiveLabel} data-hbs-tooltip={values.ss?.archiveLabel} className={["hbs-sessionsiderow-2"].filter(Boolean).join(' ')} onClick={values.ss?.archive} style={{
        "flex": "none",
        "width": "20px",
        "height": "20px",
        "borderRadius": "5px",
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "center",
        "cursor": "pointer",
        "color": "var(--text-tertiary)"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 9v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9" />
          <path d="M2 5a1 1 0 0 1 1-1h18a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM10 13h4" />
        </svg>
      </button>
      <button type="button" aria-label={uiText("会话操作")} onMouseEnter={values.tipSessOps?.enter} onMouseLeave={values.tipSessOps?.leave} className={["hbs-sessionsiderow-2"].filter(Boolean).join(' ')} onClick={values.ss?.more} style={{
        "flex": "none",
        "width": "20px",
        "height": "20px",
        "borderRadius": "5px",
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "center",
        "cursor": "pointer",
        "color": "var(--text-tertiary)"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <circle cx="12" cy="12" r="1" />
          <circle cx="19" cy="12" r="1" />
          <circle cx="5" cy="12" r="1" />
        </svg>
      </button>
      </div>
    </div>
  </>;
}
