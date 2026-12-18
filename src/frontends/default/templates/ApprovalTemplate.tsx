// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ApprovalTemplate.css';
export type ApprovalTemplateValues = {
  rootRef?: React.Ref<HTMLDivElement>;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  busy?: boolean;
  "permIcoP1"?: string | number;
  "permIcoP2"?: string | number;
  "permCat"?: React.ReactNode;
  "permDesc"?: React.ReactNode;
  "permCmd"?: React.ReactNode;
  "denyPerm"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "approvePerm"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "permOkLabel"?: React.ReactNode;
  "togglePermMore"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "closePermMore"?: () => void;
  "permMoreOn"?: boolean | string | number | boolean;
  "approveLike"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "permMore1"?: React.ReactNode;
  "approveAlways"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "permMore2"?: React.ReactNode;
  permSecondaryLabel?: string;
  permHasPrimary?: boolean;
  permHasSecondary?: boolean;
  permPrimaryDescription?: string;
  permSecondaryDescription?: string;
  permPrimaryShortcut?: boolean;
  permSecondaryShortcut?: boolean;
  permPrimaryDisabled?: boolean;
  permSecondaryDisabled?: boolean;
  permHasMore?: boolean;
  permMoreDisabled?: boolean;
  permMoreItems?: readonly {
    label: string;
    description?: string;
    disabled: boolean;
    click: React.MouseEventHandler<HTMLElement>;
  }[];
};
export interface ApprovalTemplateSlots {
  HeaderActions?: React.ReactNode;
}
export function ApprovalTemplate({
  values,
  slots = {}
}: {
  values: ApprovalTemplateValues;
  slots?: ApprovalTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div ref={values.rootRef} onKeyDown={values.onKeyDown} tabIndex={-1} data-hbs-interruption="approval" data-screen-label="权限请求浮层" role="dialog" aria-label={uiText("权限请求")} aria-busy={values.busy} style={{
      "position": "absolute",
      "left": "0",
      "right": "0",
      "bottom": "0",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "12px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "12px 14px 11px",
      "zIndex": "72"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px"
      } as CSSProperties}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d={values.permIcoP1 as React.ComponentProps<"path">["d"]} />
          <path d={values.permIcoP2 as React.ComponentProps<"path">["d"]} />
        </svg>
        <span style={{
          "fontSize": "11.5px",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          {values.permCat}
        </span>
        {slots.HeaderActions}
      </div>
      <div style={{
        "fontSize": "13px",
        "lineHeight": "1.6",
        "color": "var(--text-primary)",
        "paddingTop": "7px",
        "textWrap": "pretty"
      } as CSSProperties}>
        {values.permDesc}
      </div>
      <div style={{
        "marginTop": "8px",
        "padding": "7px 10px",
        "borderRadius": "8px",
        "background": "var(--code-bg)",
        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
        "fontSize": "11.5px",
        "lineHeight": "1.6",
        "color": "var(--text-secondary)",
        "wordBreak": "break-all",
        "whiteSpace": "pre-wrap"
      } as CSSProperties}>
        {values.permCmd}
      </div>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "flex-end",
        "gap": "8px",
        "paddingTop": "12px"
      } as CSSProperties}>
        {values.permHasSecondary !== false && <button type="button" data-hbs-approval-secondary aria-label={values.permSecondaryLabel} data-hbs-tooltip={values.permSecondaryDescription} aria-description={values.permSecondaryDescription} aria-keyshortcuts={values.permSecondaryShortcut ? 'Escape' : undefined} onClick={values.denyPerm} className={["hbs-approval-1"].filter(Boolean).join(' ')} style={{
          "height": "28px",
          "padding": "0 13px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "gap": "7px",
          "cursor": "pointer",
          "fontSize": "12px",
          "color": "var(--text-secondary)",
          "border": "1px solid var(--border-strong)"
        } as CSSProperties} disabled={values.permSecondaryDisabled}>
          <span>
            {values.permSecondaryLabel}
          </span>
          {values.permSecondaryShortcut && <span style={{
            "fontFamily": "'JetBrains Mono',Consolas,monospace",
            "fontSize": "10.5px",
            "color": "var(--text-faint)"
          } as CSSProperties}>
            {"Esc"}
          </span>}
        </button>}
        <div style={{
          "position": "relative",
          "display": "flex",
          "alignItems": "stretch"
        } as CSSProperties}>
          {values.permHasPrimary !== false && <button type="button" data-hbs-approval-primary aria-label={typeof values.permOkLabel === 'string' ? values.permOkLabel : undefined} data-hbs-tooltip={values.permPrimaryDescription} aria-description={values.permPrimaryDescription} aria-keyshortcuts={values.permPrimaryShortcut ? 'Enter' : undefined} onClick={values.approvePerm} className={["hbs-approval-2"].filter(Boolean).join(' ')} style={{
            "height": "28px",
            "padding": "0 13px",
            // 母版「更多」钮常驻，主钮只圆左边；没有「更多」时主钮自己就是整颗按钮
            "borderRadius": values.permHasMore ? "7px 0 0 7px" : "7px",
            "display": "flex",
            "alignItems": "center",
            "gap": "7px",
            "cursor": "pointer",
            "fontSize": "12px",
            "fontWeight": "500",
            "background": "var(--accent)",
            "color": "var(--accent-contrast)"
          } as CSSProperties} disabled={values.permPrimaryDisabled}>
            <span>
              {values.permOkLabel}
            </span>
            {values.permPrimaryShortcut && <span style={{
              "fontFamily": "'JetBrains Mono',Consolas,monospace",
              "fontSize": "10.5px",
              "opacity": "0.75"
            } as CSSProperties}>
              {"⏎"}
            </span>}
          </button>}
          {values.permHasMore && <button type="button" data-hbs-approval-more disabled={values.permMoreDisabled} onClick={values.togglePermMore} aria-label={uiText("更多允许方式")} aria-expanded={values.permMoreOn as React.AriaAttributes["aria-expanded"]} data-hbs-tooltip={uiText("更多允许方式")} className={["hbs-approval-3"].filter(Boolean).join(' ')} style={{
            "height": "28px",
            "width": "24px",
            "borderRadius": "0 7px 7px 0",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "background": "var(--accent)",
            "color": "var(--accent-contrast)",
            "borderLeft": "1px solid color-mix(in srgb, var(--accent-contrast) 32%, transparent)"
          } as CSSProperties}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>}
          {Boolean(values.permMoreOn) && <>
            <AnchoredPopup onDismiss={values.closePermMore} style={{
              "position": "absolute",
              "bottom": "34px",
              "right": "0",
              "minWidth": "196px",
              "width": "max-content",
              "maxWidth": "280px",
              "background": "var(--surface-elevated)",
              "borderRadius": "11px",
              "border": "1px solid var(--border-subtle)",
              "boxShadow": "var(--shadow-pop)",
              "padding": "5px",
              "zIndex": "80"
            } as CSSProperties}>{(values.permMoreItems ?? []).map((item, index) => <button type="button" onClick={item.click} className={["hbs-approval-4"].filter(Boolean).join(' ')} style={{
                "display": "flex",
                "alignItems": "center",
                "width": "100%",
                "height": "30px",
                "padding": "0 9px",
                "borderRadius": "7px",
                "cursor": "pointer",
                "fontSize": "12.5px",
                "whiteSpace": "nowrap",
                "color": "var(--text-primary)"
              } as CSSProperties} data-hbs-approval-more-choice data-hbs-tooltip={item.description} aria-description={item.description} disabled={item.disabled} key={index}>{item.label}</button>)}</AnchoredPopup>
          </>}
        </div>
      </div>
    </div>
  </>;
}
