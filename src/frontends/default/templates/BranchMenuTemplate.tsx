// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './BranchMenuTemplate.css';
export type BranchMenuTemplateValues = {
  "chipLeft"?: string | number;
  "chipBottom"?: string | number;
  "popMaxH"?: string | number;
  "branchQVal"?: string | number;
  "branchQInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "branchQPh"?: string | number;
  "branchRows"?: readonly {
    "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "hasDirty"?: boolean;
    "dirty"?: React.ReactNode;
    "active"?: boolean;
  }[];
  "branchNoHit"?: boolean;
  "branchNew"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface BranchMenuTemplateSlots {}
export function BranchMenuTemplate({
  values,
  slots = {}
}: {
  values: BranchMenuTemplateValues;
  slots?: BranchMenuTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="分支切换器" style={{
      "position": "fixed",
      "left": values.chipLeft,
      "bottom": values.chipBottom,
      "width": "274px",
      "maxHeight": values.popMaxH,
      "overflowY": "auto",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "10px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "4px",
      "zIndex": "119"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px",
        "height": "26px",
        "padding": "0 8px"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.8" strokeLinecap="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
        <input value={values.branchQVal as React.ComponentProps<"input">["value"]} onChange={values.branchQInput} placeholder={values.branchQPh as React.ComponentProps<"input">["placeholder"]} aria-label={uiText("搜索分支")} style={{
          "flex": "1",
          "minWidth": "0",
          "border": "none",
          "outline": "none",
          "background": "transparent",
          "fontSize": "12px",
          "color": "var(--text-primary)",
          "fontFamily": "inherit",
          "padding": "0"
        } as CSSProperties} />
      </div>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "height": "22px",
        "padding": "0 8px",
        "fontSize": "10.5px",
        "color": "var(--text-faint)"
      } as CSSProperties}>
        {uiText("分支")}
      </div>
      <div style={{
        "maxHeight": "196px",
        "overflowY": "auto"
      } as CSSProperties}>
        {(values.branchRows ?? []).map((br, index0) => <Fragment key={index0}>
          <button type="button" onClick={br?.pick} className={["hbs-branchmenu-1"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "flex-start",
            "gap": "7px",
            "width": "100%",
            "minHeight": "27px",
            "padding": "4px 8px",
            "borderRadius": "6px",
            "cursor": "pointer"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" style={{
              "flex": "none",
              "marginTop": "2px"
            } as CSSProperties}>
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            <div style={{
              "flex": "1",
              "minWidth": "0",
              "display": "flex",
              "flexDirection": "column",
              "gap": "1px"
            } as CSSProperties}>
              <span style={{
                "fontSize": "12px",
                "color": "var(--text-primary)",
                "textAlign": "left",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap",
                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
              } as CSSProperties}>
                {br?.name}
              </span>
              {Boolean(br?.hasDirty) && <>
                <span style={{
                  "fontSize": "10.5px",
                  "color": "var(--warning-text)",
                  "textAlign": "left"
                } as CSSProperties}>
                  {br?.dirty}
                </span>
              </>}
            </div>
            {Boolean(br?.active) && <>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none",
                "marginTop": "2px"
              } as CSSProperties}>
                <path d="M20 6 9 17l-5-5" />
              </svg>
            </>}
          </button>
        </Fragment>)}
        {Boolean(values.branchNoHit) && <>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "height": "42px",
            "padding": "0 8px",
            "fontSize": "11.5px",
            "color": "var(--text-faint)"
          } as CSSProperties}>
            {uiText("没有匹配的分支")}
          </div>
        </>}
      </div>
      <div style={{
        "height": "1px",
        "background": "var(--border-subtle)",
        "margin": "4px 0"
      } as CSSProperties} />
      <button type="button" onClick={values.branchNew} className={["hbs-branchmenu-2"].filter(Boolean).join(' ')} style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px",
        "width": "100%",
        "height": "27px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "cursor": "pointer",
        "fontSize": "12px",
        "color": "var(--text-primary)"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.8" strokeLinecap="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d="M5 12h14" />
          <path d="M12 5v14" />
        </svg>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "textAlign": "left"
        } as CSSProperties}>
          {uiText("创建并检出新分支…")}
        </span>
      </button>
    </div>
  </>;
}
