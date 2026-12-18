// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { useId, type CSSProperties } from 'react';
import type * as React from 'react';
import './ConfirmationTemplate.css';
export type ConfirmationTemplateValues = {
  pluginSource?: string;
  "confirmTitle"?: React.ReactNode;
  "confirmBody"?: React.ReactNode;
  "closeConfirm"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "confirmRun"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "confirmLabel"?: React.ReactNode;
  "confirmZIndex"?: number;
  "confirmTone"?: "danger" | "primary";
  "confirmWidth"?: string;
};
export interface ConfirmationTemplateSlots {}
export function ConfirmationTemplate({
  values,
  rootRef,
  slots = {}
}: {
  values: ConfirmationTemplateValues;
  rootRef?: React.Ref<HTMLDialogElement>;
  slots?: ConfirmationTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const titleId = useId(), bodyId = useId(), sourceId = useId()
  return <>
    <dialog ref={rootRef} data-screen-label="二次确认" className="hbs-confirmation" role="dialog" aria-modal="true"
      aria-labelledby={titleId} aria-describedby={values.pluginSource ? `${sourceId} ${bodyId}` : bodyId}
      onCancel={event => { event.preventDefault(); values.closeConfirm?.(event) }}
      onClick={event => {
        if (event.target !== event.currentTarget) return
        const rect = event.currentTarget.getBoundingClientRect()
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) values.closeConfirm?.(event)
      }} style={{
      "position": "fixed",
      "left": "50%",
      "top": "50%",
      "transform": "translate(-50%,-50%)",
      "width": values.confirmWidth ?? "320px",
      "maxWidth": "calc(100vw - 32px)",
      "background": "var(--surface-elevated)",
      "borderRadius": "12px",
      "border": "1px solid var(--border-subtle)",
      "boxShadow": "var(--shadow-pop)",
      "padding": "18px 18px 14px",
      "zIndex": values.confirmZIndex ?? 133
    } as CSSProperties}>
      {values.pluginSource && <div id={sourceId} style={{ fontSize: 11, color: 'var(--text-secondary)', marginBottom: 8 }}>
        {uiText('插件')} · <bdi>{values.pluginSource}</bdi>
      </div>}
      <div id={titleId} style={{
        "fontSize": "13px",
        "fontWeight": "600",
        "color": "var(--text-primary)",
        "marginBottom": "8px"
      } as CSSProperties}>
        {values.confirmTitle}
      </div>
      <div id={bodyId} style={{
        "fontSize": "12px",
        "color": "var(--text-secondary)",
        "lineHeight": "1.6",
        "textWrap": "pretty",
        "whiteSpace": "pre-line",
        "maxHeight": "min(60vh, 420px)",
        "overflowY": "auto"
      } as CSSProperties}>
        {values.confirmBody}
      </div>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "flex-end",
        "gap": "8px",
        "marginTop": "18px"
      } as CSSProperties}>
        <button type="button" data-confirm-action="cancel" onClick={values.closeConfirm} className={["hbs-confirmation-1"].filter(Boolean).join(' ')} style={{
          "minHeight": "28px",
          "padding": "0 14px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "cursor": "pointer",
          "whiteSpace": "normal",
          "fontSize": "12px",
          "background": "transparent",
          "color": "var(--text-secondary)",
          "border": "1px solid var(--border-strong)"
        } as CSSProperties}>
          {uiText("取消")}
        </button>
        <button type="button" data-confirm-action="confirm" onClick={values.confirmRun} className={["hbs-confirmation-2", values.confirmTone === 'primary' ? "hbs-confirmation-2--primary" : ""].filter(Boolean).join(' ')} style={{
          "minHeight": "28px",
          "padding": "0 14px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "cursor": "pointer",
          "whiteSpace": "normal",
          "fontSize": "12px",
          "background": "transparent",
          "color": values.confirmTone === 'primary' ? "var(--accent)" : "var(--danger)",
          "border": values.confirmTone === 'primary' ? "1px solid var(--accent)" : "1px solid var(--danger)"
        } as CSSProperties}>
          {values.confirmLabel}
        </button>
      </div>
    </dialog>
  </>;
}
