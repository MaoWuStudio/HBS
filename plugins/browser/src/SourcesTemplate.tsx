// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 来源.dc.html. Baseline SHA-256: bd71ed23ec6de787d7308e97c0d7012c925c5e4fb04a74c0d25b8a80256eeb15. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './SourcesTemplate.css';
export type SourcesTemplateValues = {
  "isIcon"?: boolean;
  "tipEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "px"?: string | number;
  "showImg"?: boolean;
  "src"?: string | number;
  "onErr"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "showGlobe"?: boolean;
  "showLetter"?: boolean;
  "lbg"?: string | number;
  "lfs"?: string | number;
  "letter"?: React.ReactNode;
  "isChip"?: boolean;
  "aria"?: boolean | string | number;
  "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "keydown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "domain"?: React.ReactNode;
  "isRow"?: boolean;
  "label"?: React.ReactNode;
  "hasSnippet"?: boolean;
  "snippet"?: React.ReactNode;
};
export interface SourcesTemplateSlots {}
export function SourcesTemplate({
  values,
  slots = {}
}: {
  values: SourcesTemplateValues;
  slots?: SourcesTemplateSlots;
}) {
  return <>
    {Boolean(values.isIcon) && <>
      <span onMouseEnter={values.tipEnter} onMouseLeave={values.tipLeave} style={{
        "flex": "none",
        "display": "inline-flex",
        "width": values.px,
        "height": values.px
      } as CSSProperties}>
        {Boolean(values.showImg) && <>
          <img src={values.src as React.ComponentProps<"img">["src"]} alt="" onError={values.onErr} style={{
            "width": values.px,
            "height": values.px,
            "borderRadius": "3px",
            "display": "block",
            "objectFit": "cover",
            "background": "var(--surface-2)"
          } as CSSProperties} />
        </>}
        {Boolean(values.showGlobe) && <>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "width": values.px,
            "height": values.px,
            "display": "block",
            "flex": "none"
          } as CSSProperties}>
            <circle cx="12" cy="12" r="10" />
            <path d="M2 12h20" />
            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
          </svg>
        </>}
        {Boolean(values.showLetter) && <>
          <span aria-hidden="true" style={{
            "width": values.px,
            "height": values.px,
            "borderRadius": "50%",
            "display": "inline-flex",
            "alignItems": "center",
            "justifyContent": "center",
            "background": values.lbg,
            "color": "var(--text-primary)",
            "fontSize": values.lfs,
            "fontWeight": "600",
            "lineHeight": "1"
          } as CSSProperties}>
            {values.letter}
          </span>
        </>}
      </span>
    </>}
    {Boolean(values.isChip) && <>
      <span role="link" tabIndex={0} aria-label={values.aria as React.AriaAttributes["aria-label"]} onClick={values.click} onKeyDown={values.keydown} onMouseEnter={values.tipEnter} onMouseLeave={values.tipLeave} className={["hbs-sources-1"].filter(Boolean).join(' ')} style={{
        "display": "inline-flex",
        "alignItems": "center",
        "gap": "5px",
        "height": "20px",
        "maxWidth": "100%",
        "padding": "0 7px",
        "borderRadius": "5px",
        "background": "var(--code-bg)",
        "cursor": "pointer"
      } as CSSProperties}>
        {Boolean(values.showImg) && <>
          <img src={values.src as React.ComponentProps<"img">["src"]} alt="" onError={values.onErr} style={{
            "flex": "none",
            "width": values.px,
            "height": values.px,
            "borderRadius": "3px",
            "display": "block",
            "objectFit": "cover",
            "background": "var(--surface-2)"
          } as CSSProperties} />
        </>}
        {Boolean(values.showGlobe) && <>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "width": values.px,
            "height": values.px,
            "display": "block",
            "flex": "none"
          } as CSSProperties}>
            <circle cx="12" cy="12" r="10" />
            <path d="M2 12h20" />
            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
          </svg>
        </>}
        {Boolean(values.showLetter) && <>
          <span aria-hidden="true" style={{
            "flex": "none",
            "width": values.px,
            "height": values.px,
            "borderRadius": "50%",
            "display": "inline-flex",
            "alignItems": "center",
            "justifyContent": "center",
            "background": values.lbg,
            "color": "var(--text-primary)",
            "fontSize": values.lfs,
            "fontWeight": "600",
            "lineHeight": "1"
          } as CSSProperties}>
            {values.letter}
          </span>
        </>}
        <span style={{
          "minWidth": "0",
          "maxWidth": "140px",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap",
          "fontSize": "11.5px",
          "color": "var(--text-secondary)"
        } as CSSProperties}>
          {values.domain}
        </span>
      </span>
    </>}
    {Boolean(values.isRow) && <>
      <div role="button" tabIndex={0} aria-label={values.aria as React.AriaAttributes["aria-label"]} onClick={values.click} onKeyDown={values.keydown} className={["hbs-sources-2"].filter(Boolean).join(' ')} style={{
        "display": "flex",
        "alignItems": "flex-start",
        "gap": "9px",
        "padding": "7px 9px",
        "borderRadius": "9px",
        "cursor": "pointer"
      } as CSSProperties}>
        <span style={{
          "flex": "none",
          "display": "inline-flex",
          "marginTop": "1px",
          "width": values.px,
          "height": values.px
        } as CSSProperties}>
          {Boolean(values.showImg) && <>
            <img src={values.src as React.ComponentProps<"img">["src"]} alt="" onError={values.onErr} style={{
              "width": values.px,
              "height": values.px,
              "borderRadius": "3px",
              "display": "block",
              "objectFit": "cover",
              "background": "var(--surface-2)"
            } as CSSProperties} />
          </>}
          {Boolean(values.showGlobe) && <>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
              "width": values.px,
              "height": values.px,
              "display": "block",
              "flex": "none"
            } as CSSProperties}>
              <circle cx="12" cy="12" r="10" />
              <path d="M2 12h20" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
          </>}
          {Boolean(values.showLetter) && <>
            <span aria-hidden="true" style={{
              "width": values.px,
              "height": values.px,
              "borderRadius": "50%",
              "display": "inline-flex",
              "alignItems": "center",
              "justifyContent": "center",
              "background": values.lbg,
              "color": "var(--text-primary)",
              "fontSize": values.lfs,
              "fontWeight": "600",
              "lineHeight": "1"
            } as CSSProperties}>
              {values.letter}
            </span>
          </>}
        </span>
        <div style={{
          "flex": "1",
          "minWidth": "0",
          "display": "flex",
          "flexDirection": "column",
          "gap": "2px"
        } as CSSProperties}>
          <div style={{
            "display": "flex",
            "alignItems": "baseline",
            "gap": "7px",
            "minWidth": "0"
          } as CSSProperties}>
            <span style={{
              "flex": "0 1 auto",
              "minWidth": "0",
              "fontSize": "12.5px",
              "fontWeight": "500",
              "color": "var(--text-primary)",
              "whiteSpace": "nowrap",
              "overflow": "hidden",
              "textOverflow": "ellipsis"
            } as CSSProperties}>
              {values.label}
            </span>
            <span style={{
              "flex": "none",
              "fontSize": "11px",
              "color": "var(--text-tertiary)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.domain}
            </span>
          </div>
          {Boolean(values.hasSnippet) && <>
            <span style={{
              "fontSize": "12px",
              "lineHeight": "1.6",
              "color": "var(--text-secondary)",
              "display": "-webkit-box",
              "WebkitLineClamp": "2",
              "WebkitBoxOrient": "vertical",
              "overflow": "hidden",
              "textWrap": "pretty"
            } as CSSProperties}>
              {values.snippet}
            </span>
          </>}
        </div>
      </div>
    </>}
  </>;
}
