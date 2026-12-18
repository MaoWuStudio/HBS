// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html「快速打开器」. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './QuickOpenTemplate.css';
export type QuickOpenTemplateValues = {
  "qoDown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "qoLeft"?: string | number;
  "qoTop"?: string | number;
  "qoTransform"?: string | number;
  "qoSelect"?: string | number;
  "qoIsFile"?: boolean;
  "qoIsCmd"?: boolean;
  "qoIsSess"?: boolean;
  "qoIsSym"?: boolean;
  "qoQuery"?: string | number;
  "qoInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "qoPlaceholder"?: string | number;
  "qoModeName"?: React.ReactNode;
  "qoChipsOn"?: boolean;
  "qoTabs"?: readonly {
    "on"?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "weight"?: string | number;
    "color"?: string | number;
    "bg"?: string | number;
    "name"?: React.ReactNode;
  }[];
  "qoGroups"?: readonly {
    "hasLabel"?: boolean;
    "label"?: React.ReactNode;
    "rows"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "title"?: string | number;
      "bg"?: string | number;
      "isFile"?: boolean;
      "path"?: unknown;
      "isGlyph"?: boolean;
      "iconColor"?: string | number;
      "p1"?: string | number;
      "p2"?: string | number;
      "pre"?: React.ReactNode;
      "hit"?: React.ReactNode;
      "post"?: React.ReactNode;
      "meta"?: React.ReactNode;
    }[];
  }[];
  "fileIconMode"?: unknown;
  "qoHasNotice"?: boolean;
  "qoNotice"?: React.ReactNode;
  "qoHintFiles"?: boolean;
  "qoHintSearch"?: boolean;
};
export interface QuickOpenTemplateSlots {
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
  }) => React.ReactNode;
}
export function QuickOpenTemplate({
  values,
  slots = {}
}: {
  values: QuickOpenTemplateValues;
  slots?: QuickOpenTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="快速打开器" onMouseDown={values.qoDown} style={{
      "position": "fixed",
      "left": values.qoLeft,
      "top": values.qoTop,
      "transform": values.qoTransform,
      "width": "560px",
      "maxWidth": "calc(100vw - 48px)",
      "maxHeight": "calc(100vh - 16px)",
      "display": "flex",
      "flexDirection": "column",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "14px",
      "boxShadow": "var(--shadow-float)",
      "zIndex": "119",
      "overflow": "hidden",
      "cursor": "move",
      "userSelect": values.qoSelect
    } as CSSProperties}>
      <div style={{
        "flex": "none",
        "height": "44px",
        "display": "flex",
        "alignItems": "center",
        "gap": "10px",
        "padding": "0 14px"
      } as CSSProperties}>
        {Boolean(values.qoIsFile) && <>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
        </>}
        {Boolean(values.qoIsCmd) && <>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="m4 17 6-6-6-6" />
            <path d="M12 19h8" />
          </svg>
        </>}
        {Boolean(values.qoIsSess) && <>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        </>}
        {Boolean(values.qoIsSym) && <>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <circle cx="12" cy="12" r="4" />
            <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
          </svg>
        </>}
        <input value={values.qoQuery as React.ComponentProps<"input">["value"]} onChange={values.qoInput} placeholder={values.qoPlaceholder as React.ComponentProps<"input">["placeholder"]} style={{
          "flex": "1",
          "minWidth": "0",
          "height": "42px",
          "border": "none",
          "outline": "none",
          "background": "transparent",
          "fontSize": "13px",
          "color": "var(--text-primary)",
          "fontFamily": "inherit"
        } as CSSProperties} />
        <span style={{
          "flex": "none",
          "height": "19px",
          "lineHeight": "19px",
          "padding": "0 7px",
          "borderRadius": "5px",
          "background": "var(--surface-2)",
          "fontSize": "11px",
          "color": "var(--text-tertiary)",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {values.qoModeName}
        </span>
      </div>
      <div style={{
        "flex": "none",
        "height": "1px",
        "background": "var(--border-subtle)"
      } as CSSProperties} />
      {Boolean(values.qoChipsOn) && <>
        <div style={{
          "flex": "none",
          "display": "flex",
          "alignItems": "center",
          "gap": "3px",
          "padding": "8px 12px 7px",
          "borderBottom": "1px solid var(--border-subtle)"
        } as CSSProperties}>
          {(values.qoTabs ?? []).map((qt, index0) => <Fragment key={index0}>
            <button type="button" role="radio" aria-checked={qt?.on as React.AriaAttributes["aria-checked"]} onClick={qt?.click} style={{
              "flex": "none",
              "height": "24px",
              "padding": "0 10px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "cursor": "pointer",
              "fontSize": "11.5px",
              "fontWeight": qt?.weight,
              "color": qt?.color,
              "background": qt?.bg,
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {qt?.name}
            </button>
          </Fragment>)}
        </div>
      </>}
      <div style={{
        "flex": "1",
        "minHeight": "0",
        "maxHeight": "288px",
        "overflowY": "auto",
        "overflowX": "hidden",
        "padding": "5px"
      } as CSSProperties}>
        {(values.qoGroups ?? []).map((g, index1) => <Fragment key={index1}>
          <div>
            {Boolean(g?.hasLabel) && <>
              <div style={{
                "padding": "6px 9px 3px",
                "fontSize": "11px",
                "color": "var(--text-faint)"
              } as CSSProperties}>
                {g?.label}
              </div>
            </>}
            {(g?.rows ?? []).map((r, index2) => <Fragment key={index2}>
              <button type="button" onClick={r?.click} title={r?.title as React.ComponentProps<"button">["title"]} className={["hbs-quickopen-1"].filter(Boolean).join(' ')} style={{
                "width": "100%",
                "display": "flex",
                "alignItems": "center",
                "gap": "10px",
                "height": "34px",
                "padding": "0 9px",
                "borderRadius": "8px",
                "textAlign": "left",
                "cursor": "pointer",
                "background": r?.bg
              } as CSSProperties}>
                {Boolean(r?.isFile) && <>
                  <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                    {slots.FileIcon?.({
                      "kind": "file",
                      "path": r?.path,
                      "size": "16",
                      "mode": values.fileIconMode
                    })}
                  </div>
                </>}
                {Boolean(r?.isGlyph) && <>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={r?.iconColor as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d={r?.p1 as React.ComponentProps<"path">["d"]} />
                    <path d={r?.p2 as React.ComponentProps<"path">["d"]} />
                  </svg>
                </>}
                <span style={{
                  "flex": "1 1 auto",
                  "minWidth": "0",
                  "fontSize": "12.5px",
                  "color": "var(--text-primary)",
                  "whiteSpace": "nowrap",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis"
                } as CSSProperties}>
                  {r?.pre}
                  <span style={{
                    "color": "var(--accent)",
                    "fontWeight": "600"
                  } as CSSProperties}>
                    {r?.hit}
                  </span>
                  {r?.post}
                </span>
                <span style={{
                  "flex": "none",
                  "maxWidth": "46%",
                  "fontSize": "11.5px",
                  "color": "var(--text-faint)",
                  "whiteSpace": "nowrap",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis",
                  "direction": "rtl"
                } as CSSProperties}>
                  {/* rtl 只为让长路径从左边截断；bdi 让内容按自己的方向排，否则 Ctrl+, / .gitignore 的首尾标点会被排到另一头 */}
                  <bdi>{r?.meta}</bdi>
                </span>
              </button>
            </Fragment>)}
          </div>
        </Fragment>)}
        {Boolean(values.qoHasNotice) && <>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "9px",
            "height": "34px",
            "padding": "0 9px",
            "fontSize": "12px",
            "color": "var(--text-faint)"
          } as CSSProperties}>
            {values.qoNotice}
          </div>
        </>}
      </div>
      <div style={{
        "flex": "none",
        "height": "1px",
        "background": "var(--border-subtle)"
      } as CSSProperties} />
      <div style={{
        "flex": "none",
        "height": "30px",
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "flex-end",
        "gap": "16px",
        "padding": "0 14px",
        "fontSize": "11px",
        "color": "var(--text-faint)",
        "whiteSpace": "nowrap",
        "overflow": "hidden"
      } as CSSProperties}>
        <span>
          {uiText("↑↓ 选择")}
        </span>
        {Boolean(values.qoHintFiles) && <>
          <span>
            {uiText("Enter 在面板打开")}
          </span>
        </>}
        {Boolean(values.qoHintFiles) && <>
          <span>
            {uiText("Shift+Enter 放大打开")}
          </span>
        </>}
        {Boolean(values.qoHintSearch) && <>
          <span>
            {uiText("Enter 打开")}
          </span>
        </>}
        <span>
          {uiText("Esc 关闭")}
        </span>
      </div>
    </div>
  </>;
}
