// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ToastTemplate.css';
export type ToastTemplateValues = {
  toastDismissLabel?: string;
  toastDismissClick?: () => void;
  "toastText"?: React.ReactNode;
  "toastHasAct"?: boolean;
  "toastActClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "toastActLabel"?: React.ReactNode;
  /** 与母版的出入：母版只有成功型（accent 对勾），产品四类提示都走这张卡，各用自己的图标和颜色。 */
  toastTone?: 'success' | 'info' | 'warning' | 'error';
};
const TOAST_ICONS = {
  success: { color: 'var(--accent)', paths: ['M20 6 9 17l-5-5'] },
  info: { color: 'var(--text-tertiary)', paths: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 16v-4M12 8h.01'] },
  warning: { color: 'var(--warning-text)', paths: ['m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z', 'M12 9v4M12 17h.01'] },
  error: { color: 'var(--danger)', paths: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 8v4M12 16h.01'] },
} as const;
export interface ToastTemplateSlots {}
export function ToastTemplate({
  values,
  slots = {}
}: {
  values: ToastTemplateValues;
  slots?: ToastTemplateSlots;
}) {
  const icon = TOAST_ICONS[values.toastTone ?? 'success'];
  return <>
    <div data-screen-label="提示 toast" style={{
      "position": "fixed",
      "left": "50%",
      "bottom": "26px",
      "maxWidth": "calc(100vw - 24px)",
      "boxSizing": "border-box",
      "transform": "translateX(-50%)",
      "display": "flex",
      "alignItems": "center",
      "gap": "8px",
      "height": "34px",
      "padding": "0 14px",
      "borderRadius": "9px",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "boxShadow": "var(--shadow-pop)",
      "fontSize": "12px",
      "color": "var(--text-primary)",
      "whiteSpace": "nowrap",
      "zIndex": "140"
    } as CSSProperties}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={icon.color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
        "flex": "none"
      } as CSSProperties}>
        {icon.paths.map((d) => <path key={d} d={d} />)}
      </svg>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }} title={typeof values.toastText === 'string' ? values.toastText : undefined}>
        {values.toastText}
      </span>
      {Boolean(values.toastHasAct) && <>
        <button type="button" onClick={values.toastActClick} className={["hbs-toast-1"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "height": "22px",
          "padding": "0 8px",
          "margin": "0 -6px 0 2px",
          "borderRadius": "6px",
          "cursor": "pointer",
          "fontSize": "12px",
          "color": "var(--accent)"
        } as CSSProperties}>
          {values.toastActLabel}
        </button>
      </>}
      {values.toastDismissLabel && <button type="button" aria-label={values.toastDismissLabel} title={values.toastDismissLabel}
        style={{ flex: 'none', color: 'var(--text-tertiary)', cursor: 'pointer', padding: '0 4px', fontSize: 16 }}
        onClick={values.toastDismissClick}>×</button>}
    </div>
  </>;
}
