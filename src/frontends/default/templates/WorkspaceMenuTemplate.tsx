// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './WorkspaceMenuTemplate.css';
export type WorkspaceMenuTemplateValues = {
  "chipLeft"?: string | number;
  "chipBottom"?: string | number;
  "wsQVal"?: string | number;
  "wsQInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ctxWsOptions"?: readonly {
    "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "active"?: boolean;
  }[];
  "ctxWsNoHit"?: boolean;
  "ctxWsManage"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ctxWsNew"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsDetachClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface WorkspaceMenuTemplateSlots {}
export function WorkspaceMenuTemplate({
  values,
  slots = {}
}: {
  values: WorkspaceMenuTemplateValues;
  slots?: WorkspaceMenuTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="工作区胶囊菜单" style={{
      "position": "fixed",
      "left": values.chipLeft,
      "bottom": values.chipBottom,
      "width": "226px",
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
        <input value={values.wsQVal as React.ComponentProps<"input">["value"]} onChange={values.wsQInput} placeholder={uiText("搜索工作区")} aria-label={uiText("搜索工作区")} style={{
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
        "maxHeight": "164px",
        "overflowY": "auto"
      } as CSSProperties}>
        {(values.ctxWsOptions ?? []).map((cw, index0) => <Fragment key={index0}>
          <button type="button" onClick={cw?.pick} className={["hbs-workspacemenu-1"].filter(Boolean).join(' ')} style={{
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
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
            </svg>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "textAlign": "left",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {cw?.name}
            </span>
            {Boolean(cw?.active) && <>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d="M20 6 9 17l-5-5" />
              </svg>
            </>}
          </button>
        </Fragment>)}
        {Boolean(values.ctxWsNoHit) && <>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "height": "42px",
            "padding": "0 8px",
            "fontSize": "11.5px",
            "color": "var(--text-faint)"
          } as CSSProperties}>
            {uiText("没有匹配的工作区")}
          </div>
        </>}
      </div>
      <div style={{
        "height": "1px",
        "background": "var(--border-subtle)",
        "margin": "4px 0"
      } as CSSProperties} />
      <button type="button" onClick={values.ctxWsManage} className={["hbs-workspacemenu-2"].filter(Boolean).join(' ')} style={{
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
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
        </svg>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "textAlign": "left"
        } as CSSProperties}>
          {uiText("管理工作区路径")}
        </span>
      </button>
      <button type="button" onClick={values.ctxWsNew} className={["hbs-workspacemenu-3"].filter(Boolean).join(' ')} style={{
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
          {uiText("新建工作区")}
        </span>
      </button>
      <button type="button" onClick={values.wsDetachClick} className={["hbs-workspacemenu-4"].filter(Boolean).join(' ')} style={{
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
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.9" strokeLinecap="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </svg>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "textAlign": "left"
        } as CSSProperties}>
          {uiText("不在工作区中工作")}
        </span>
      </button>
    </div>
  </>;
}
