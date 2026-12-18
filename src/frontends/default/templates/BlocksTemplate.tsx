// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 块渲染.dc.html. Baseline SHA-256: 0e66416954cb69706cca88c867e802b6f0a6fe5ead34066e2b78e51e2ecce672. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './BlocksTemplate.css';
export type BlocksTemplateValues = {
  "selUp"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "selDown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "width"?: string | number;
  "pad"?: string | number;
  "font"?: string | number;
  "zoom"?: string | number;
  "selOn"?: boolean;
  "selLeft"?: string | number;
  "selTop"?: string | number;
  "selHold"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "selAdd"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "selAnno"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "hasMeta"?: boolean;
  "meta"?: React.ReactNode;
  "hasTitle"?: boolean;
  "title"?: React.ReactNode;
  "roBlocks"?: readonly {
    "blkId"?: string | number;
    "margin"?: string | number;
    "hasAnno"?: boolean;
    "annoBadgeClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "annoTip"?: boolean | string | number;
    "annoNo"?: React.ReactNode;
    "annoComposeOn"?: boolean;
    "annoThreadOn"?: boolean;
    "isH2"?: boolean;
    "segs"?: readonly {
      "isPlain"?: boolean;
      "text"?: React.ReactNode;
      "isBold"?: boolean;
      "isItalic"?: boolean;
      "isStrike"?: boolean;
      "isUnder"?: boolean;
      "isClr"?: boolean;
      "clrColor"?: string | number;
      "clrBg"?: string | number;
      "isCode"?: boolean;
      "isLink"?: boolean;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    }[];
    "isH3"?: boolean;
    "isP"?: boolean;
    "isUl"?: boolean;
    "items"?: readonly {
      "mb"?: string | number;
      "segs"?: readonly {
        "isPlain"?: boolean;
        "text"?: React.ReactNode;
        "isBold"?: boolean;
        "isItalic"?: boolean;
        "isStrike"?: boolean;
        "isUnder"?: boolean;
        "isClr"?: boolean;
        "clrColor"?: string | number;
        "clrBg"?: string | number;
        "isCode"?: boolean;
        "isLink"?: boolean;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "boxBd"?: string | number;
      "boxBg"?: string | number;
      "done"?: boolean;
      "deco"?: string | number;
      "color"?: string | number;
    }[];
    "isOl"?: boolean;
    "isTodo"?: boolean;
    "isCode"?: boolean;
    "codeLang"?: unknown;
    "codeLines"?: unknown;
    "isCallout"?: boolean;
    "isQuote"?: boolean;
  }[];
  "badgeLeft"?: string | number;
  "annoToast"?: unknown;
  "annoQuote"?: unknown;
  "annoValue"?: unknown;
  "annoInput"?: unknown;
  "annoSubmit"?: unknown;
  "annoCancel"?: unknown;
  "annoThread"?: unknown;
  "annoReply"?: unknown;
  "annoResolve"?: unknown;
  "annoClose"?: unknown;
  "codeCopy"?: unknown;
};
export interface BlocksTemplateSlots {
  Annotation?: (props: {
    "onToast"?: unknown;
    "mode"?: unknown;
    "quote"?: unknown;
    "value"?: unknown;
    "onInput"?: unknown;
    "onSubmit"?: unknown;
    "onCancel"?: unknown;
    "anno"?: unknown;
    "onReply"?: unknown;
    "onResolve"?: unknown;
    "onClose"?: unknown;
  }) => React.ReactNode;
  CodeBlock?: (props: {
    "lang"?: unknown;
    "lines"?: unknown;
    "onCopy"?: unknown;
  }) => React.ReactNode;
}
export function BlocksTemplate({
  values,
  slots = {}
}: {
  values: BlocksTemplateValues;
  slots?: BlocksTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-hbs-doccol="1" onMouseUp={values.selUp} onMouseDown={values.selDown} style={{
      "position": "relative",
      "maxWidth": values.width,
      "margin": "0 auto",
      "padding": values.pad,
      "fontFamily": values.font,
      "zoom": values.zoom
    } as CSSProperties}>
      {Boolean(values.selOn) && <>
        <div data-screen-label="选区浮出工具条" style={{
          "position": "absolute",
          "zIndex": "8",
          "left": values.selLeft,
          "top": values.selTop,
          "display": "flex",
          "alignItems": "center",
          "height": "30px",
          "padding": "0 6px",
          "borderRadius": "8px",
          "background": "var(--surface-elevated)",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-float)",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          <button type="button" onMouseDown={values.selHold} onClick={values.selAdd} className={["hbs-blocks-1"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "6px",
            "height": "22px",
            "padding": "0 8px",
            "borderRadius": "6px",
            "cursor": "pointer",
            "color": "var(--text-primary)",
            "fontSize": "11.5px"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
              <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.5c1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
            </svg>
            <span>
              {uiText("添加到对话")}
            </span>
          </button>
          <button type="button" onMouseDown={values.selHold} onClick={values.selAnno} className={["hbs-blocks-2"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "6px",
            "height": "22px",
            "padding": "0 8px",
            "borderRadius": "6px",
            "cursor": "pointer",
            "color": "var(--text-primary)",
            "fontSize": "11.5px"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              <path d="M8 9h8M8 13h5" />
            </svg>
            <span>
              {uiText("批注")}
            </span>
          </button>
        </div>
      </>}
      {Boolean(values.hasMeta) && <>
        <div style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "8px",
          "marginBottom": "8px",
          "fontSize": "11.5px",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
            <path d="M14 2v4a2 2 0 0 0 2 2h4" />
          </svg>
          <span style={{
            "minWidth": "0",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {values.meta}
          </span>
        </div>
      </>}
      {Boolean(values.hasTitle) && <>
        <h1 style={{
          "fontSize": "26px",
          "fontWeight": "650",
          "lineHeight": "1.35",
          "margin": "0 0 18px",
          "color": "var(--text-primary)",
          "letterSpacing": "-0.2px"
        } as CSSProperties}>
          {values.title}
        </h1>
      </>}
      {(values.roBlocks ?? []).map((db, index0) => <Fragment key={index0}>
        <div data-hbs-blk={db?.blkId} style={{
          "position": "relative",
          "margin": db?.margin
        } as CSSProperties}>
          {Boolean(db?.hasAnno) && <>
            <button type="button" onClick={db?.annoBadgeClick} aria-label={db?.annoTip as React.AriaAttributes["aria-label"]} style={{
              "position": "absolute",
              "left": values.badgeLeft,
              "top": "3px",
              "width": "16px",
              "height": "16px",
              "borderRadius": "50%",
              "background": "var(--accent)",
              "color": "var(--accent-contrast)",
              "fontSize": "10px",
              "lineHeight": "16px",
              "textAlign": "center",
              "fontWeight": "500",
              "cursor": "pointer",
              "zIndex": "7"
            } as CSSProperties}>
              {db?.annoNo}
            </button>
          </>}
          {Boolean(db?.annoComposeOn) && <>
            <div style={{
              "position": "absolute",
              "left": "0",
              "top": "calc(100% + 6px)",
              "width": "320px",
              "maxWidth": "100%",
              "zIndex": "9"
            } as CSSProperties}>
              <div className="sc-host" data-sc-name="鸿宝书 批注">
                {slots.Annotation?.({
                  "onToast": values.annoToast,
                  "mode": "compose",
                  "quote": values.annoQuote,
                  "value": values.annoValue,
                  "onInput": values.annoInput,
                  "onSubmit": values.annoSubmit,
                  "onCancel": values.annoCancel
                })}
              </div>
            </div>
          </>}
          {Boolean(db?.annoThreadOn) && <>
            <div style={{
              "position": "absolute",
              "left": "0",
              "top": "calc(100% + 6px)",
              "width": "300px",
              "maxWidth": "100%",
              "zIndex": "9"
            } as CSSProperties}>
              <div className="sc-host" data-sc-name="鸿宝书 批注">
                {slots.Annotation?.({
                  "onToast": values.annoToast,
                  "mode": "thread",
                  "anno": values.annoThread,
                  "onReply": values.annoReply,
                  "onResolve": values.annoResolve,
                  "onClose": values.annoClose
                })}
              </div>
            </div>
          </>}
          {Boolean(db?.isH2) && <>
            <h2 data-hbs-head={db?.blkId} style={{
              "fontSize": "18px",
              "fontWeight": "600",
              "lineHeight": "1.4",
              "minHeight": "1.4em",
              "margin": "0",
              "color": "var(--text-primary)",
              "whiteSpace": "pre-wrap"
            } as CSSProperties}>
              {(db?.segs ?? []).map((sg, index1) => <Fragment key={index1}>
                {Boolean(sg?.isPlain) && <>
                  {sg?.text}
                </>}
                {Boolean(sg?.isBold) && <>
                  <b>
                    {sg?.text}
                  </b>
                </>}
                {Boolean(sg?.isItalic) && <>
                  <i>
                    {sg?.text}
                  </i>
                </>}
                {Boolean(sg?.isStrike) && <>
                  <s>
                    {sg?.text}
                  </s>
                </>}
                {Boolean(sg?.isUnder) && <>
                  <u>
                    {sg?.text}
                  </u>
                </>}
                {Boolean(sg?.isClr) && <>
                  <span style={{
                    "color": sg?.clrColor,
                    "background": sg?.clrBg,
                    "borderRadius": "3px"
                  } as CSSProperties}>
                    {sg?.text}
                  </span>
                </>}
                {Boolean(sg?.isCode) && <>
                  <code style={{
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "12.5px",
                    "background": "var(--code-bg)",
                    "borderRadius": "4px",
                    "padding": "1px 5px"
                  } as CSSProperties}>
                    {sg?.text}
                  </code>
                </>}
                {Boolean(sg?.isLink) && <>
                  <a role="link" tabIndex={0} onClick={sg?.click} style={{
                    "cursor": "pointer"
                  } as CSSProperties}>
                    {sg?.text}
                  </a>
                </>}
              </Fragment>)}
            </h2>
          </>}
          {Boolean(db?.isH3) && <>
            <h3 data-hbs-head={db?.blkId} style={{
              "fontSize": "16px",
              "fontWeight": "600",
              "lineHeight": "1.5",
              "minHeight": "1.5em",
              "margin": "0",
              "color": "var(--text-primary)",
              "whiteSpace": "pre-wrap"
            } as CSSProperties}>
              {(db?.segs ?? []).map((sg, index2) => <Fragment key={index2}>
                {Boolean(sg?.isPlain) && <>
                  {sg?.text}
                </>}
                {Boolean(sg?.isBold) && <>
                  <b>
                    {sg?.text}
                  </b>
                </>}
                {Boolean(sg?.isItalic) && <>
                  <i>
                    {sg?.text}
                  </i>
                </>}
                {Boolean(sg?.isStrike) && <>
                  <s>
                    {sg?.text}
                  </s>
                </>}
                {Boolean(sg?.isUnder) && <>
                  <u>
                    {sg?.text}
                  </u>
                </>}
                {Boolean(sg?.isClr) && <>
                  <span style={{
                    "color": sg?.clrColor,
                    "background": sg?.clrBg,
                    "borderRadius": "3px"
                  } as CSSProperties}>
                    {sg?.text}
                  </span>
                </>}
                {Boolean(sg?.isCode) && <>
                  <code style={{
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "12.5px",
                    "background": "var(--code-bg)",
                    "borderRadius": "4px",
                    "padding": "1px 5px"
                  } as CSSProperties}>
                    {sg?.text}
                  </code>
                </>}
                {Boolean(sg?.isLink) && <>
                  <a role="link" tabIndex={0} onClick={sg?.click} style={{
                    "cursor": "pointer"
                  } as CSSProperties}>
                    {sg?.text}
                  </a>
                </>}
              </Fragment>)}
            </h3>
          </>}
          {Boolean(db?.isP) && <>
            <p style={{
              "margin": "0",
              "minHeight": "1.85em",
              "fontSize": "14px",
              "lineHeight": "1.85",
              "color": "var(--text-primary)",
              "whiteSpace": "pre-wrap"
            } as CSSProperties}>
              {(db?.segs ?? []).map((sg, index3) => <Fragment key={index3}>
                {Boolean(sg?.isPlain) && <>
                  {sg?.text}
                </>}
                {Boolean(sg?.isBold) && <>
                  <b>
                    {sg?.text}
                  </b>
                </>}
                {Boolean(sg?.isItalic) && <>
                  <i>
                    {sg?.text}
                  </i>
                </>}
                {Boolean(sg?.isStrike) && <>
                  <s>
                    {sg?.text}
                  </s>
                </>}
                {Boolean(sg?.isUnder) && <>
                  <u>
                    {sg?.text}
                  </u>
                </>}
                {Boolean(sg?.isClr) && <>
                  <span style={{
                    "color": sg?.clrColor,
                    "background": sg?.clrBg,
                    "borderRadius": "3px"
                  } as CSSProperties}>
                    {sg?.text}
                  </span>
                </>}
                {Boolean(sg?.isCode) && <>
                  <code style={{
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "12.5px",
                    "background": "var(--code-bg)",
                    "borderRadius": "4px",
                    "padding": "1px 5px"
                  } as CSSProperties}>
                    {sg?.text}
                  </code>
                </>}
                {Boolean(sg?.isLink) && <>
                  <a role="link" tabIndex={0} onClick={sg?.click} style={{
                    "cursor": "pointer"
                  } as CSSProperties}>
                    {sg?.text}
                  </a>
                </>}
              </Fragment>)}
            </p>
          </>}
          {Boolean(db?.isUl) && <>
            <ul style={{
              "margin": "0",
              "paddingLeft": "22px",
              "fontSize": "14px",
              "lineHeight": "1.85",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {(db?.items ?? []).map((li, index4) => <Fragment key={index4}>
                <li style={{
                  "marginBottom": li?.mb,
                  "minHeight": "1.85em"
                } as CSSProperties}>
                  {(li?.segs ?? []).map((sg, index5) => <Fragment key={index5}>
                    {Boolean(sg?.isPlain) && <>
                      {sg?.text}
                    </>}
                    {Boolean(sg?.isBold) && <>
                      <b>
                        {sg?.text}
                      </b>
                    </>}
                    {Boolean(sg?.isItalic) && <>
                      <i>
                        {sg?.text}
                      </i>
                    </>}
                    {Boolean(sg?.isStrike) && <>
                      <s>
                        {sg?.text}
                      </s>
                    </>}
                    {Boolean(sg?.isUnder) && <>
                      <u>
                        {sg?.text}
                      </u>
                    </>}
                    {Boolean(sg?.isClr) && <>
                      <span style={{
                        "color": sg?.clrColor,
                        "background": sg?.clrBg,
                        "borderRadius": "3px"
                      } as CSSProperties}>
                        {sg?.text}
                      </span>
                    </>}
                    {Boolean(sg?.isCode) && <>
                      <code style={{
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontSize": "12.5px",
                        "background": "var(--code-bg)",
                        "borderRadius": "4px",
                        "padding": "1px 5px"
                      } as CSSProperties}>
                        {sg?.text}
                      </code>
                    </>}
                    {Boolean(sg?.isLink) && <>
                      <a role="link" tabIndex={0} onClick={sg?.click} style={{
                        "cursor": "pointer"
                      } as CSSProperties}>
                        {sg?.text}
                      </a>
                    </>}
                  </Fragment>)}
                </li>
              </Fragment>)}
            </ul>
          </>}
          {Boolean(db?.isOl) && <>
            <ol style={{
              "margin": "0",
              "paddingLeft": "22px",
              "fontSize": "14px",
              "lineHeight": "1.85",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {(db?.items ?? []).map((li, index6) => <Fragment key={index6}>
                <li style={{
                  "marginBottom": li?.mb,
                  "minHeight": "1.85em"
                } as CSSProperties}>
                  {(li?.segs ?? []).map((sg, index7) => <Fragment key={index7}>
                    {Boolean(sg?.isPlain) && <>
                      {sg?.text}
                    </>}
                    {Boolean(sg?.isBold) && <>
                      <b>
                        {sg?.text}
                      </b>
                    </>}
                    {Boolean(sg?.isItalic) && <>
                      <i>
                        {sg?.text}
                      </i>
                    </>}
                    {Boolean(sg?.isStrike) && <>
                      <s>
                        {sg?.text}
                      </s>
                    </>}
                    {Boolean(sg?.isUnder) && <>
                      <u>
                        {sg?.text}
                      </u>
                    </>}
                    {Boolean(sg?.isClr) && <>
                      <span style={{
                        "color": sg?.clrColor,
                        "background": sg?.clrBg,
                        "borderRadius": "3px"
                      } as CSSProperties}>
                        {sg?.text}
                      </span>
                    </>}
                    {Boolean(sg?.isCode) && <>
                      <code style={{
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontSize": "12.5px",
                        "background": "var(--code-bg)",
                        "borderRadius": "4px",
                        "padding": "1px 5px"
                      } as CSSProperties}>
                        {sg?.text}
                      </code>
                    </>}
                    {Boolean(sg?.isLink) && <>
                      <a role="link" tabIndex={0} onClick={sg?.click} style={{
                        "cursor": "pointer"
                      } as CSSProperties}>
                        {sg?.text}
                      </a>
                    </>}
                  </Fragment>)}
                </li>
              </Fragment>)}
            </ol>
          </>}
          {Boolean(db?.isTodo) && <>
            <div style={{
              "display": "flex",
              "flexDirection": "column",
              "gap": "4px",
              "fontSize": "14px",
              "lineHeight": "1.85",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {(db?.items ?? []).map((li, index8) => <Fragment key={index8}>
                <div style={{
                  "display": "flex",
                  "alignItems": "flex-start",
                  "gap": "9px"
                } as CSSProperties}>
                  <span aria-hidden="true" style={{
                    "flex": "none",
                    "width": "15px",
                    "height": "15px",
                    "marginTop": "6px",
                    "borderRadius": "4px",
                    "border": "1.5px solid " + (li?.boxBd ?? ''),
                    "background": li?.boxBg,
                    "display": "flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "color": "var(--accent-contrast)"
                  } as CSSProperties}>
                    {Boolean(li?.done) && <>
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    </>}
                  </span>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "minHeight": "1.85em",
                    "textDecoration": li?.deco,
                    "color": li?.color
                  } as CSSProperties}>
                    {(li?.segs ?? []).map((sg, index9) => <Fragment key={index9}>
                      {Boolean(sg?.isPlain) && <>
                        {sg?.text}
                      </>}
                      {Boolean(sg?.isBold) && <>
                        <b>
                          {sg?.text}
                        </b>
                      </>}
                      {Boolean(sg?.isItalic) && <>
                        <i>
                          {sg?.text}
                        </i>
                      </>}
                      {Boolean(sg?.isStrike) && <>
                        <s>
                          {sg?.text}
                        </s>
                      </>}
                      {Boolean(sg?.isUnder) && <>
                        <u>
                          {sg?.text}
                        </u>
                      </>}
                      {Boolean(sg?.isClr) && <>
                        <span style={{
                          "color": sg?.clrColor,
                          "background": sg?.clrBg,
                          "borderRadius": "3px"
                        } as CSSProperties}>
                          {sg?.text}
                        </span>
                      </>}
                      {Boolean(sg?.isCode) && <>
                        <code style={{
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                          "fontSize": "12.5px",
                          "background": "var(--code-bg)",
                          "borderRadius": "4px",
                          "padding": "1px 5px"
                        } as CSSProperties}>
                          {sg?.text}
                        </code>
                      </>}
                      {Boolean(sg?.isLink) && <>
                        <a role="link" tabIndex={0} onClick={sg?.click} style={{
                          "cursor": "pointer"
                        } as CSSProperties}>
                          {sg?.text}
                        </a>
                      </>}
                    </Fragment>)}
                  </span>
                </div>
              </Fragment>)}
            </div>
          </>}
          {Boolean(db?.isCode) && <>
            <div className="sc-host" data-sc-name="鸿宝书 代码块">
              {slots.CodeBlock?.({
                "lang": db?.codeLang,
                "lines": db?.codeLines,
                "onCopy": values.codeCopy
              })}
            </div>
          </>}
          {Boolean(db?.isCallout) && <>
            <div style={{
              "display": "flex",
              "gap": "10px",
              "borderRadius": "9px",
              "background": "var(--accent-soft)",
              "padding": "11px 14px",
              "fontSize": "13px",
              "lineHeight": "1.75",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none",
                "marginTop": "2px"
              } as CSSProperties}>
                <circle cx="12" cy="12" r="10" />
                <path d="M12 16v-4" />
                <path d="M12 8h.01" />
              </svg>
              <span style={{
                "whiteSpace": "pre-wrap",
                "minHeight": "1.75em"
              } as CSSProperties}>
                {(db?.segs ?? []).map((sg, index10) => <Fragment key={index10}>
                  {Boolean(sg?.isPlain) && <>
                    {sg?.text}
                  </>}
                  {Boolean(sg?.isBold) && <>
                    <b>
                      {sg?.text}
                    </b>
                  </>}
                  {Boolean(sg?.isItalic) && <>
                    <i>
                      {sg?.text}
                    </i>
                  </>}
                  {Boolean(sg?.isStrike) && <>
                    <s>
                      {sg?.text}
                    </s>
                  </>}
                  {Boolean(sg?.isUnder) && <>
                    <u>
                      {sg?.text}
                    </u>
                  </>}
                  {Boolean(sg?.isClr) && <>
                    <span style={{
                      "color": sg?.clrColor,
                      "background": sg?.clrBg,
                      "borderRadius": "3px"
                    } as CSSProperties}>
                      {sg?.text}
                    </span>
                  </>}
                  {Boolean(sg?.isCode) && <>
                    <code style={{
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "fontSize": "12.5px",
                      "background": "var(--code-bg)",
                      "borderRadius": "4px",
                      "padding": "1px 5px"
                    } as CSSProperties}>
                      {sg?.text}
                    </code>
                  </>}
                  {Boolean(sg?.isLink) && <>
                    <a role="link" tabIndex={0} onClick={sg?.click} style={{
                      "cursor": "pointer"
                    } as CSSProperties}>
                      {sg?.text}
                    </a>
                  </>}
                </Fragment>)}
              </span>
            </div>
          </>}
          {Boolean(db?.isQuote) && <>
            <div style={{
              "borderLeft": "3px solid var(--border-strong)",
              "padding": "1px 0 1px 14px",
              "minHeight": "1.85em",
              "fontSize": "14px",
              "lineHeight": "1.85",
              "color": "var(--text-secondary)",
              "whiteSpace": "pre-wrap"
            } as CSSProperties}>
              {(db?.segs ?? []).map((sg, index11) => <Fragment key={index11}>
                {Boolean(sg?.isPlain) && <>
                  {sg?.text}
                </>}
                {Boolean(sg?.isBold) && <>
                  <b>
                    {sg?.text}
                  </b>
                </>}
                {Boolean(sg?.isItalic) && <>
                  <i>
                    {sg?.text}
                  </i>
                </>}
                {Boolean(sg?.isStrike) && <>
                  <s>
                    {sg?.text}
                  </s>
                </>}
                {Boolean(sg?.isUnder) && <>
                  <u>
                    {sg?.text}
                  </u>
                </>}
                {Boolean(sg?.isClr) && <>
                  <span style={{
                    "color": sg?.clrColor,
                    "background": sg?.clrBg,
                    "borderRadius": "3px"
                  } as CSSProperties}>
                    {sg?.text}
                  </span>
                </>}
                {Boolean(sg?.isCode) && <>
                  <code style={{
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "12.5px",
                    "background": "var(--code-bg)",
                    "borderRadius": "4px",
                    "padding": "1px 5px"
                  } as CSSProperties}>
                    {sg?.text}
                  </code>
                </>}
                {Boolean(sg?.isLink) && <>
                  <a role="link" tabIndex={0} onClick={sg?.click} style={{
                    "cursor": "pointer"
                  } as CSSProperties}>
                    {sg?.text}
                  </a>
                </>}
              </Fragment>)}
            </div>
          </>}
        </div>
      </Fragment>)}
    </div>
  </>;
}
