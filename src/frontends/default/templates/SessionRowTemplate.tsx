// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './SessionRowTemplate.css';
export type SessionRowTemplateValues = {
  "c"?: {
    "id"?: string | number;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "onKeyDown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "pinned"?: boolean;
    "plain"?: boolean;
    "title"?: React.ReactNode;
    "activity"?: React.ReactNode;
    "archiveLabel"?: string;
    "archived"?: boolean;
    "archive"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "more"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "tipSessOps"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
};
export interface SessionRowTemplateSlots {}
export function SessionRowTemplate({
  values,
  slots = {}
}: {
  values: SessionRowTemplateValues;
  slots?: SessionRowTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：行本身多挂 onClick / onKeyDown（母版的会话行没有点击绑定，靠脚本委托）；
        归档钮的值名沿用 archiveLabel / archive / archived，图标按 archived 二选一，而不是母版的 archLabel / archClick / archP1 / archP2 四个绑定。 */}
    <div role="button" tabIndex={0} data-sess-id={values.c?.id} onMouseEnter={values.c?.enter} onMouseLeave={values.c?.leave} onClick={values.c?.click} onKeyDown={values.c?.onKeyDown} className={["hbs-block", "hbs-sessionrow-1"].filter(Boolean).join(' ')} style={{
      "display": "flex",
      "position": "relative",
      "alignItems": "center",
      "gap": "8px",
      "height": "29px",
      "padding": "0 8px",
      "borderRadius": "8px",
      "cursor": "pointer",
      "background": values.c?.bg
    } as CSSProperties}>
      {Boolean(values.c?.pinned) && <>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d="M12 17v5" />
          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </svg>
      </>}
      {values.c?.activity}
      {Boolean(values.c?.plain && !values.c?.activity) && <>
        <div style={{
          "width": "11px",
          "height": "11px",
          "flex": "none",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center"
        } as CSSProperties}>
          <div style={{
            "width": "6px",
            "height": "6px",
            "borderRadius": "50%",
            "border": "1.5px solid var(--border-strong)"
          } as CSSProperties} />
        </div>
      </>}
      <span className="hbs-session-title" style={{
        "flex": "1",
        "minWidth": "0",
        "overflow": "hidden",
        "textOverflow": "ellipsis",
        "whiteSpace": "nowrap",
        "fontSize": "12.5px",
        "color": "var(--text-secondary)"
      } as CSSProperties}>
        {values.c?.title}
      </span>
      <div className="hbs-handle hbs-session-actions" style={{
        "position": "absolute",
        "right": "8px",
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "2px"
      } as CSSProperties}>
      <button type="button" aria-label={values.c?.archiveLabel} data-hbs-tooltip={values.c?.archiveLabel} onClick={values.c?.archive} className={["hbs-sessionrow-3"].filter(Boolean).join(' ')} style={{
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
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="4" width="20" height="5" rx="1" />
          {Boolean(values.c?.archived)
            ? <path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M12 18v-6M9 15l3-3 3 3" />
            : <path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M10 13h4" />}
        </svg>
      </button>
      <button type="button" aria-label={uiText("会话操作")} onMouseEnter={values.tipSessOps?.enter} onMouseLeave={values.tipSessOps?.leave} onClick={values.c?.more} className={["hbs-sessionrow-2"].filter(Boolean).join(' ')} style={{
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
