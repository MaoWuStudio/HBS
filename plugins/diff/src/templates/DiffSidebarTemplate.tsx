// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '../environment';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './DiffSidebarTemplate.css';
export type DiffSidebarTemplateValues = {
  "diffScopes"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "color"?: string | number;
    "weight"?: string | number;
    "name"?: React.ReactNode;
  }[];
  "diffFileCount"?: string | number;
  "diffAdded"?: string | number;
  "diffRemoved"?: string | number;
  "diffGroups"?: readonly {
    "name"?: React.ReactNode;
    "count"?: React.ReactNode;
    "items"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "path"?: string | number;
      "bg"?: string | number;
      "opacity"?: string | number;
      "dotBg"?: string | number;
      "dotBorder"?: string | number;
      "strike"?: string | number;
      "dir"?: React.ReactNode;
      "weight"?: string | number;
      "color"?: string | number;
      "name"?: React.ReactNode;
      "add"?: string | number;
      "del"?: string | number;
      "more"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    }[];
    "hasMore"?: boolean;
    "showMore"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "moreLabel"?: React.ReactNode;
  }[];
  "acceptAll"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "discardAll"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "commitChanges"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface DiffSidebarTemplateSlots {}
export function DiffSidebarTemplate({
  values,
  slots = {}
}: {
  values: DiffSidebarTemplateValues;
  slots?: DiffSidebarTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div style={{
      "flex": "1",
      "overflowY": "auto",
      "padding": "0 10px 8px 10px",
      "minHeight": "0"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "2px",
        "padding": "0 0 4px 0",
        "fontSize": "12px"
      } as CSSProperties}>
        {(values.diffScopes ?? []).map((sc, index0) => <Fragment key={index0}>
          <button type="button" onClick={sc?.click} className={["hbs-diffsidebar-1"].filter(Boolean).join(' ')} style={{
            "display": "block",
            "padding": "3px 9px",
            "borderRadius": "6px",
            "cursor": "pointer",
            "background": sc?.bg,
            "color": sc?.color,
            "fontWeight": sc?.weight
          } as CSSProperties}>
            {sc?.name}
          </button>
        </Fragment>)}
      </div>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "5px",
        "height": "22px",
        "padding": "0 4px",
        "fontSize": "11.5px",
        "color": "var(--text-tertiary)"
      } as CSSProperties}>
        <span>
          {(values.diffFileCount ?? '') + uiText(" 个文件")}
        </span>
        <span style={{
          "color": "var(--text-faint)"
        } as CSSProperties}>
          {"·"}
        </span>
        <span style={{
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "color": "var(--success)"
        } as CSSProperties}>
          {"+" + (values.diffAdded ?? '')}
        </span>
        <span style={{
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "color": "var(--danger)"
        } as CSSProperties}>
          {"−" + (values.diffRemoved ?? '')}
        </span>
      </div>
      {(values.diffGroups ?? []).map((g, index1) => <Fragment key={index1}>
        <div>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "6px",
            "height": "24px",
            "padding": "0 4px",
            "marginTop": "8px",
            "color": "var(--text-tertiary)",
            "fontSize": "11px",
            "fontWeight": "500"
          } as CSSProperties}>
            <span>
              {g?.name}
            </span>
            <span style={{
              "color": "var(--text-faint)",
              "fontWeight": "400"
            } as CSSProperties}>
              {g?.count}
            </span>
          </div>
          {(g?.items ?? []).map((f, index2) => <Fragment key={index2}>
            <div role="button" tabIndex={0} onClick={f?.click} title={f?.path as React.ComponentProps<"div">["title"]} className={["hbs-block", "hbs-diffsidebar-2"].filter(Boolean).join(' ')} style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "7px",
              "height": "30px",
              "padding": "0 4px 0 8px",
              "borderRadius": "7px",
              "cursor": "pointer",
              "background": f?.bg,
              "opacity": f?.opacity
            } as CSSProperties}>
              <span style={{
                "flex": "none",
                "width": "12px",
                "height": "12px",
                "borderRadius": "50%",
                "background": f?.dotBg,
                "border": f?.dotBorder,
                "boxSizing": "border-box"
              } as CSSProperties} />
              <span style={{
                "flex": "0 1 auto",
                "minWidth": "0",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap",
                "direction": "rtl",
                "unicodeBidi": "plaintext",
                "fontSize": "11.5px",
                "color": "var(--text-faint)",
                "textDecoration": f?.strike
              } as CSSProperties}>
                {f?.dir}
              </span>
              <span style={{
                "flex": "none",
                "fontSize": "12.5px",
                "fontWeight": f?.weight,
                "color": f?.color,
                "textDecoration": f?.strike,
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {f?.name}
              </span>
              <div style={{
                "flex": "1",
                "minWidth": "6px"
              } as CSSProperties} />
              <span style={{
                "flex": "none",
                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                "fontSize": "11px",
                "color": "var(--success)"
              } as CSSProperties}>
                {"+" + (f?.add ?? '')}
              </span>
              <span style={{
                "flex": "none",
                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                "fontSize": "11px",
                "color": "var(--danger)"
              } as CSSProperties}>
                {"−" + (f?.del ?? '')}
              </span>
              <button type="button" aria-label={uiText("更多操作")} title={uiText("更多操作")} onClick={f?.more} className={["hbs-handle", "hbs-diffsidebar-3"].filter(Boolean).join(' ')} style={{
                "width": "20px",
                "height": "20px",
                "borderRadius": "5px",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "color": "var(--text-tertiary)",
                "flex": "none"
              } as CSSProperties}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <circle cx="12" cy="12" r="1" />
                  <circle cx="19" cy="12" r="1" />
                  <circle cx="5" cy="12" r="1" />
                </svg>
              </button>
            </div>
          </Fragment>)}
          {Boolean(g?.hasMore) && <>
            <button type="button" onClick={g?.showMore} className={["hbs-diffsidebar-4"].filter(Boolean).join(' ')} style={{
              "display": "flex",
              "alignItems": "center",
              "width": "100%",
              "height": "26px",
              "padding": "0 8px",
              "borderRadius": "7px",
              "textAlign": "left",
              "cursor": "pointer",
              "fontSize": "11.5px",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              {g?.moreLabel}
            </button>
          </>}
        </div>
      </Fragment>)}
    </div>
    <div style={{
      "flex": "none",
      "height": "34px",
      "display": "flex",
      "alignItems": "center",
      "gap": "2px",
      "padding": "0 6px",
      "marginRight": "4px",
      "borderTop": "1px solid var(--border-subtle)"
    } as CSSProperties}>
      <button type="button" onClick={values.acceptAll} className={["hbs-diffsidebar-5"].filter(Boolean).join(' ')} style={{
        "height": "24px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "display": "flex",
        "alignItems": "center",
        "cursor": "pointer",
        "fontSize": "12px",
        "color": "var(--text-secondary)"
      } as CSSProperties}>
        {uiText("全部采纳")}
      </button>
      <button type="button" onClick={values.discardAll} className={["hbs-diffsidebar-6"].filter(Boolean).join(' ')} style={{
        "height": "24px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "display": "flex",
        "alignItems": "center",
        "cursor": "pointer",
        "fontSize": "12px",
        "color": "var(--text-secondary)"
      } as CSSProperties}>
        {uiText("全部丢弃")}
      </button>
      <div style={{
        "flex": "1"
      } as CSSProperties} />
      <button type="button" onClick={values.commitChanges} className={["hbs-diffsidebar-7"].filter(Boolean).join(' ')} style={{
        "height": "24px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "display": "flex",
        "alignItems": "center",
        "cursor": "pointer",
        "fontSize": "12px",
        "color": "var(--accent)"
      } as CSSProperties}>
        {uiText("提交…")}
      </button>
    </div>
  </>;
}
