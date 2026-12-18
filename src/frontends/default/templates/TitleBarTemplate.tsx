// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import type { CSSProperties } from 'react';
import type * as React from 'react';
import './TitleBarTemplate.css';
export type TitleBarTemplateValues = {
  "windowControlsOnly"?: boolean;
  "sidebarToggleLabel"?: boolean | string | number;
  "tipSidebar"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "sidebarOpen"?: boolean | string | number;
  "sidebarSide"?: 'left' | 'right';
  "toggleSidebar"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipBack"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "navBack"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipFwd"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "navFwd"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "minimizeWindow"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "maximizeWindow"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "closeWindow"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface TitleBarTemplateSlots {}
export function TitleBarTemplate({
  values,
  slots = {}
}: {
  values: TitleBarTemplateValues;
  slots?: TitleBarTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="标题栏" data-hbs-window-drag="true" style={{
      "height": "36px",
      "flex": "none",
      "display": "flex",
      "alignItems": "center",
      "paddingLeft": "6px",
      "userSelect": "none"
    } as CSSProperties}>
      {values.windowControlsOnly ? <div style={{ flex: 1 }} /> : <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "8px",
        "flex": "1",
        "minWidth": "0"
      } as CSSProperties}>
        <button type="button" aria-label={values.sidebarToggleLabel as React.AriaAttributes["aria-label"]} onMouseEnter={values.tipSidebar?.enter} onMouseLeave={values.tipSidebar?.leave} aria-pressed={values.sidebarOpen as React.AriaAttributes["aria-pressed"]} onClick={values.toggleSidebar} className={["hbs-titlebar-1"].filter(Boolean).join(' ')} style={{
          "width": "28px",
          "height": "28px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "flex": "none"
        } as CSSProperties}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2.5" />
            <path d={values.sidebarSide === 'right' ? "M15 3v18" : "M9 3v18"} />
          </svg>
        </button>
        <button type="button" aria-label={uiText("后退")} onMouseEnter={values.tipBack?.enter} onMouseLeave={values.tipBack?.leave} onClick={values.navBack} className={["hbs-titlebar-3"].filter(Boolean).join(' ')} style={{
          "width": "28px",
          "height": "28px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "flex": "none"
        } as CSSProperties}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="m12 19-7-7 7-7" />
            <path d="M19 12H5" />
          </svg>
        </button>
        <button type="button" aria-label={uiText("前进")} onMouseEnter={values.tipFwd?.enter} onMouseLeave={values.tipFwd?.leave} onClick={values.navFwd} className={["hbs-titlebar-4"].filter(Boolean).join(' ')} style={{
          "width": "28px",
          "height": "28px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-faint)",
          "flex": "none"
        } as CSSProperties}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="m12 5 7 7-7 7" />
            <path d="M5 12h14" />
          </svg>
        </button>
      </div>}
      <div style={{
        "display": "flex",
        "alignItems": "stretch",
        "height": "36px"
      } as CSSProperties}>
        <button type="button" aria-label={uiText("最小化")} onClick={values.minimizeWindow} className={["hbs-titlebar-7"].filter(Boolean).join(' ')} style={{
          "width": "44px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "default",
          "color": "var(--text-secondary)"
        } as CSSProperties}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M5 12h14" />
          </svg>
        </button>
        <button type="button" aria-label={uiText("最大化或还原")} onClick={values.maximizeWindow} className={["hbs-titlebar-8"].filter(Boolean).join(' ')} style={{
          "width": "44px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "default",
          "color": "var(--text-secondary)"
        } as CSSProperties}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="4" y="4" width="16" height="16" rx="1.5" />
          </svg>
        </button>
        <button type="button" aria-label={uiText("关闭窗口")} onClick={values.closeWindow} className={["hbs-titlebar-9"].filter(Boolean).join(' ')} style={{
          "width": "44px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "default",
          "color": "var(--text-secondary)"
        } as CSSProperties}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </div>
    </div>
  </>;
}
