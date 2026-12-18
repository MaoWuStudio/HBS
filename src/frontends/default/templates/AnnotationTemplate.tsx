// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 批注.dc.html. Baseline SHA-256: 7f3e7844ad3d36004630da9a280b2d676a5edfba0349ec72b830e7db1d5e0f88. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './AnnotationTemplate.css';
export type AnnotationTemplateValues = {
  "rootRef"?: React.Ref<HTMLElement>;
  "dragOver"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "dragLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "drop"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "width"?: string | number;
  "edge"?: string | number;
  "isCompose"?: boolean;
  "hasQuote"?: boolean;
  "quote"?: React.ReactNode;
  "inputRef"?: React.Ref<HTMLElement>;
  "value"?: string | number;
  "onInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "composeKey"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "paste"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "placeholder"?: string | number;
  "clip"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "enterColor"?: string | number;
  "hasAtts"?: boolean;
  "atts"?: readonly {
    "isImg"?: boolean;
    "name"?: boolean | string | number;
    "isFile"?: boolean;
    "short"?: React.ReactNode;
    "remove"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "isThread"?: boolean;
  "by"?: React.ReactNode;
  "at"?: React.ReactNode;
  "close"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "comment"?: React.ReactNode;
  "hasThreadAtts"?: boolean;
  "threadAtts"?: readonly {
    "isImg"?: boolean;
    "preview"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "aria"?: boolean | string | number;
    "isFile"?: boolean;
    "name"?: unknown;
    "short"?: React.ReactNode;
  }[];
  "replies"?: readonly {
    "by"?: React.ReactNode;
    "at"?: React.ReactNode;
    "text"?: React.ReactNode;
  }[];
  "reply"?: string | number;
  "replyInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "replyKey"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "replyPaste"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "replyClip"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "canResolve"?: boolean;
  "resolve"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "hasRatts"?: boolean;
  "ratts"?: readonly {
    "isImg"?: boolean;
    "name"?: boolean | string | number;
    "isFile"?: boolean;
    "short"?: React.ReactNode;
    "remove"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "prevOn"?: boolean;
  "prevLeft"?: string | number;
  "prevTop"?: string | number;
  "prevName"?: React.ReactNode;
};
export interface AnnotationTemplateSlots {
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
  }) => React.ReactNode;
}
export function AnnotationTemplate({
  values,
  slots = {}
}: {
  values: AnnotationTemplateValues;
  slots?: AnnotationTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div ref={values.rootRef as React.ComponentProps<"div">["ref"]} data-anno-bubble="1" onDragOver={values.dragOver} onDragLeave={values.dragLeave} onDrop={values.drop} style={{
      "width": values.width,
      "maxWidth": "100%",
      "background": "var(--surface-elevated)",
      "border": "1px solid " + (values.edge ?? ''),
      "borderRadius": "11px",
      "boxShadow": "var(--shadow-pop)",
      "fontFamily": "var(--font-family, 'Inter','Segoe UI','PingFang SC','Microsoft YaHei',-apple-system,sans-serif)"
    } as CSSProperties}>
      {Boolean(values.isCompose) && <>
        <div data-screen-label="批注 · 写一条" style={{
          "padding": "8px 10px"
        } as CSSProperties}>
          {Boolean(values.hasQuote) && <>
            <div style={{
              "fontSize": "11.5px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "padding": "0 0 6px 28px"
            } as CSSProperties}>
              {values.quote}
            </div>
          </>}
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "8px"
          } as CSSProperties}>
            <span aria-hidden="true" style={{
              "flex": "none",
              "width": "20px",
              "height": "20px",
              "borderRadius": "50%",
              "background": "var(--accent-soft)",
              "color": "var(--accent)",
              "fontSize": "10px",
              "lineHeight": "20px",
              "textAlign": "center",
              "fontWeight": "500"
            } as CSSProperties}>
              {uiText("你")}
            </span>
            <input ref={values.inputRef as React.ComponentProps<"input">["ref"]} value={values.value as React.ComponentProps<"input">["value"]} onChange={values.onInput} onKeyDown={values.composeKey} onPaste={values.paste} placeholder={values.placeholder as React.ComponentProps<"input">["placeholder"]} aria-label={uiText("添加批注")} style={{
              "flex": "1",
              "minWidth": "0",
              "height": "26px",
              "border": "none",
              "outline": "none",
              "background": "transparent",
              "padding": "0",
              "fontSize": "12.5px",
              "color": "var(--text-primary)",
              "fontFamily": "inherit"
            } as CSSProperties} />
            <button type="button" onClick={values.clip} aria-label={uiText("添加附件")} className={["hbs-annotation-1"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "20px",
              "height": "20px",
              "borderRadius": "5px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              </svg>
            </button>
            <span aria-hidden="true" style={{
              "flex": "none",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "color": values.enterColor
            } as CSSProperties}>
              {"↵"}
            </span>
          </div>
          {Boolean(values.hasAtts) && <>
            <div style={{
              "display": "flex",
              "flexWrap": "wrap",
              "gap": "8px",
              "margin": "7px 0 1px 28px"
            } as CSSProperties}>
              {(values.atts ?? []).map((at, index0) => <Fragment key={index0}>
                <div style={{
                  "position": "relative"
                } as CSSProperties}>
                  {Boolean(at?.isImg) && <>
                    <span aria-label={at?.name as React.AriaAttributes["aria-label"]} style={{
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "width": "28px",
                      "height": "21px",
                      "borderRadius": "4px",
                      "background": "var(--surface-2)",
                      "color": "var(--text-faint)"
                    } as CSSProperties}>
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                        <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                      </svg>
                    </span>
                  </>}
                  {Boolean(at?.isFile) && <>
                    <span style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "4px",
                      "height": "21px",
                      "padding": "0 6px",
                      "borderRadius": "4px",
                      "background": "var(--surface-2)"
                    } as CSSProperties}>
                      <div className="sc-host" data-sc-name="鸿宝书 文件图标" style={{
                        "height": "12px"
                      } as CSSProperties}>
                        {slots.FileIcon?.({
                          "kind": "file",
                          "path": at?.name,
                          "size": "12"
                        })}
                      </div>
                      <span style={{
                        "fontSize": "11px",
                        "color": "var(--text-secondary)",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {at?.short}
                      </span>
                    </span>
                  </>}
                  <button type="button" onClick={at?.remove} aria-label={uiText("移除附件")} className={["hbs-annotation-2"].filter(Boolean).join(' ')} style={{
                    "position": "absolute",
                    "right": "-7px",
                    "top": "-7px",
                    "width": "16px",
                    "height": "16px",
                    "borderRadius": "50%",
                    "display": "flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "cursor": "pointer",
                    "opacity": "0",
                    "background": "var(--surface-elevated)",
                    "border": "1px solid var(--border-subtle)",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
                      <path d="M18 6 6 18" />
                      <path d="m6 6 12 12" />
                    </svg>
                  </button>
                </div>
              </Fragment>)}
            </div>
          </>}
        </div>
      </>}
      {Boolean(values.isThread) && <>
        <div data-screen-label="批注 · 线程" style={{
          "padding": "10px 12px 10px"
        } as CSSProperties}>
          <div style={{
            "display": "flex",
            "alignItems": "baseline",
            "gap": "8px"
          } as CSSProperties}>
            <span style={{
              "flex": "none",
              "fontSize": "12px",
              "fontWeight": "500",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {values.by}
            </span>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "fontSize": "11px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.at}
            </span>
            <button type="button" onClick={values.close} aria-label={uiText("关闭")} className={["hbs-annotation-3"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "18px",
              "height": "18px",
              "borderRadius": "5px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)",
              "margin": "-2px -4px 0 0"
            } as CSSProperties}>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          {Boolean(values.hasQuote) && <>
            <div style={{
              "fontSize": "11.5px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "marginTop": "3px"
            } as CSSProperties}>
              {values.quote}
            </div>
          </>}
          <div style={{
            "fontSize": "12.5px",
            "lineHeight": "1.6",
            "color": "var(--text-primary)",
            "marginTop": "5px",
            "textWrap": "pretty"
          } as CSSProperties}>
            {values.comment}
          </div>
          {Boolean(values.hasThreadAtts) && <>
            <div style={{
              "display": "flex",
              "flexWrap": "wrap",
              "gap": "8px",
              "marginTop": "8px"
            } as CSSProperties}>
              {(values.threadAtts ?? []).map((ta, index1) => <Fragment key={index1}>
                <div>
                  {Boolean(ta?.isImg) && <>
                    <button type="button" onClick={ta?.preview} aria-label={ta?.aria as React.AriaAttributes["aria-label"]} className={["hbs-annotation-4"].filter(Boolean).join(' ')} style={{
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "width": "56px",
                      "height": "42px",
                      "borderRadius": "5px",
                      "background": "var(--surface-2)",
                      "color": "var(--text-faint)",
                      "cursor": "pointer"
                    } as CSSProperties}>
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                        <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                      </svg>
                    </button>
                  </>}
                  {Boolean(ta?.isFile) && <>
                    <span style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "5px",
                      "height": "22px",
                      "padding": "0 7px",
                      "borderRadius": "5px",
                      "background": "var(--surface-2)"
                    } as CSSProperties}>
                      <div className="sc-host" data-sc-name="鸿宝书 文件图标" style={{
                        "height": "12px"
                      } as CSSProperties}>
                        {slots.FileIcon?.({
                          "kind": "file",
                          "path": ta?.name,
                          "size": "12"
                        })}
                      </div>
                      <span style={{
                        "fontSize": "11px",
                        "color": "var(--text-secondary)",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {ta?.short}
                      </span>
                    </span>
                  </>}
                </div>
              </Fragment>)}
            </div>
          </>}
          {(values.replies ?? []).map((rp, index2) => <Fragment key={index2}>
            <div style={{
              "marginTop": "8px",
              "paddingLeft": "10px",
              "borderLeft": "2px solid var(--border-subtle)"
            } as CSSProperties}>
              <div style={{
                "display": "flex",
                "alignItems": "baseline",
                "gap": "8px"
              } as CSSProperties}>
                <span style={{
                  "fontSize": "12px",
                  "fontWeight": "500",
                  "color": "var(--text-secondary)"
                } as CSSProperties}>
                  {rp?.by}
                </span>
                <span style={{
                  "fontSize": "11px",
                  "color": "var(--text-faint)"
                } as CSSProperties}>
                  {rp?.at}
                </span>
              </div>
              <div style={{
                "fontSize": "12.5px",
                "lineHeight": "1.6",
                "color": "var(--text-primary)",
                "marginTop": "2px",
                "textWrap": "pretty"
              } as CSSProperties}>
                {rp?.text}
              </div>
            </div>
          </Fragment>)}
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "6px",
            "marginTop": "10px"
          } as CSSProperties}>
            <input value={values.reply as React.ComponentProps<"input">["value"]} onChange={values.replyInput} onKeyDown={values.replyKey} onPaste={values.replyPaste} placeholder={uiText("回复…")} aria-label={uiText("回复")} className={["hbs-annotation-5"].filter(Boolean).join(' ')} style={{
              "flex": "1",
              "minWidth": "0",
              "height": "28px",
              "borderRadius": "7px",
              "background": "var(--surface-2)",
              "border": "1px solid var(--border-subtle)",
              "outline": "none",
              "padding": "0 9px",
              "fontSize": "12px",
              "color": "var(--text-primary)",
              "fontFamily": "inherit"
            } as CSSProperties} />
            <button type="button" onClick={values.replyClip} aria-label={uiText("回复里添加附件")} className={["hbs-annotation-6"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "20px",
              "height": "20px",
              "borderRadius": "5px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              </svg>
            </button>
            {Boolean(values.canResolve) && <>
              <button type="button" onClick={values.resolve} className={["hbs-annotation-7"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 10px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "color": "var(--text-secondary)"
              } as CSSProperties}>
                {uiText("解决")}
              </button>
            </>}
          </div>
          {Boolean(values.hasRatts) && <>
            <div style={{
              "display": "flex",
              "flexWrap": "wrap",
              "gap": "8px",
              "marginTop": "7px"
            } as CSSProperties}>
              {(values.ratts ?? []).map((ra, index3) => <Fragment key={index3}>
                <div style={{
                  "position": "relative"
                } as CSSProperties}>
                  {Boolean(ra?.isImg) && <>
                    <span aria-label={ra?.name as React.AriaAttributes["aria-label"]} style={{
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "width": "28px",
                      "height": "21px",
                      "borderRadius": "4px",
                      "background": "var(--surface-2)",
                      "color": "var(--text-faint)"
                    } as CSSProperties}>
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                        <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                      </svg>
                    </span>
                  </>}
                  {Boolean(ra?.isFile) && <>
                    <span style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "4px",
                      "height": "21px",
                      "padding": "0 6px",
                      "borderRadius": "4px",
                      "background": "var(--surface-2)"
                    } as CSSProperties}>
                      <div className="sc-host" data-sc-name="鸿宝书 文件图标" style={{
                        "height": "12px"
                      } as CSSProperties}>
                        {slots.FileIcon?.({
                          "kind": "file",
                          "path": ra?.name,
                          "size": "12"
                        })}
                      </div>
                      <span style={{
                        "fontSize": "11px",
                        "color": "var(--text-secondary)",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {ra?.short}
                      </span>
                    </span>
                  </>}
                  <button type="button" onClick={ra?.remove} aria-label={uiText("移除附件")} className={["hbs-annotation-8"].filter(Boolean).join(' ')} style={{
                    "position": "absolute",
                    "right": "-7px",
                    "top": "-7px",
                    "width": "16px",
                    "height": "16px",
                    "borderRadius": "50%",
                    "display": "flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "cursor": "pointer",
                    "opacity": "0",
                    "background": "var(--surface-elevated)",
                    "border": "1px solid var(--border-subtle)",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
                      <path d="M18 6 6 18" />
                      <path d="m6 6 12 12" />
                    </svg>
                  </button>
                </div>
              </Fragment>)}
            </div>
          </>}
        </div>
      </>}
      {Boolean(values.prevOn) && <>
        <div data-screen-label="批注附件预览" style={{
          "position": "fixed",
          "left": values.prevLeft,
          "top": values.prevTop,
          "width": "240px",
          "padding": "6px",
          "background": "var(--surface-elevated)",
          "border": "1px solid var(--border-subtle)",
          "borderRadius": "10px",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": "140"
        } as CSSProperties}>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "width": "100%",
            "height": "171px",
            "borderRadius": "6px",
            "background": "var(--surface-2)",
            "color": "var(--text-faint)"
          } as CSSProperties}>
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
              <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
            </svg>
          </div>
          <div style={{
            "padding": "6px 3px 1px",
            "fontSize": "11px",
            "color": "var(--text-tertiary)",
            "whiteSpace": "nowrap",
            "overflow": "hidden",
            "textOverflow": "ellipsis"
          } as CSSProperties}>
            {values.prevName}
          </div>
        </div>
      </>}
    </div>
  </>;
}
