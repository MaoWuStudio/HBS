// SPDX-License-Identifier: MPL-2.0
/** Existing browser preferences editor; retains the original modal interactions. */
import { AnchoredPopup } from '../../shared/AnchoredPopup'
import { Fragment,type CSSProperties } from 'react'
import type * as React from 'react'
import { usePrototypeText } from './environment'
import { usePrototypeModalFocus } from '../../shared/usePrototypeModalFocus'
import './ConfigurationTemplate.css'
export type ConfigurationTemplateValues={v?:{
    "edShow"?: boolean;
    "edClose"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "edCrumb"?: React.ReactNode;
    "edTag"?: React.ReactNode;
    "edHeadActs"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "w"?: string | number;
      "fg"?: string | number;
      "bg"?: string | number;
      "bd"?: string | number;
      "label"?: React.ReactNode;
    }[];
    "edHasTabs"?: boolean;
    "edTabs"?: readonly {
      "on"?: boolean | string | number;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "weight"?: string | number;
      "fg"?: string | number;
      "bg"?: string | number;
      "name"?: React.ReactNode;
    }[];
    "edShowMeta"?: boolean;
    "edHasNote"?: boolean;
    "edNoteBg"?: string | number;
    "edNote"?: React.ReactNode;
    "edMetas"?: readonly {
      "label"?: React.ReactNode;
      "resColor"?: string | number;
      "res"?: React.ReactNode;
      "isArea"?: boolean;
      "text"?: React.ReactNode;
      "change"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "ph"?: string | number;
      "font"?: string | number;
      "isLine"?: boolean;
      "inputType"?: React.HTMLInputTypeAttribute;
      "isRO"?: boolean;
      "hasSegs"?: boolean;
      "segs"?: readonly {
        "on"?: boolean | string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "weight"?: string | number;
        "color"?: string | number;
        "bg"?: string | number;
        "name"?: React.ReactNode;
      }[];
      "hasChips"?: boolean;
      "chips"?: readonly {
        "on"?: boolean | string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "bg"?: string | number;
        "color"?: string | number;
        "border"?: string | number;
        "agent"?: boolean;
        "name"?: React.ReactNode;
      }[];
      "hasInput"?: boolean;
      "inputVal"?: string | number;
      "inputChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "inputPh"?: string | number;
      "inputW"?: string | number;
      "hasTagLike"?: boolean;
      "tagChips"?: readonly {
        "name"?: React.ReactNode;
        "aria"?: boolean | string | number;
        "remove"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "tagFont"?: string | number;
      "hasTagPicker"?: boolean;
      "tagPicker"?: {
        "popKey"?: string | number;
        "openClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "open"?: boolean | string | number | boolean;
        "q"?: string | number;
        "qInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "groups"?: readonly {
          "extName"?: React.ReactNode;
          "rows"?: readonly {
            "active"?: boolean | string | number;
            "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
            "rowColor"?: string | number;
            "name"?: React.ReactNode;
            "desc"?: React.ReactNode;
            "tick"?: React.ReactNode;
          }[];
        }[];
        "noHit"?: boolean;
      };
      "hasTagInput"?: boolean;
      "tagInput"?: {
        "value"?: string | number;
        "change"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "key"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "ph"?: string | number;
        "w"?: string | number;
      };
      "tagEmptyOn"?: boolean;
      "tagEmpty"?: React.ReactNode;
      "tok"?: React.ReactNode;
      "hasHint"?: boolean;
      "hintLines"?: readonly {
        "t"?: React.ReactNode;
      }[];
    }[];
    "edHasFiles"?: boolean;
    "edFilesMeta"?: React.ReactNode;
    "edFiles"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "name"?: React.ReactNode;
      "size"?: React.ReactNode;
    }[];
    "edFileAdd"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "edFilesHint"?: readonly {
      "t"?: React.ReactNode;
    }[];
    "edShowDoc"?: boolean;
    "edDoc"?: readonly {
      "isUL"?: boolean;
      "items"?: readonly {
        "text"?: string | number;
        "change"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "ro"?: boolean;
      "isH"?: boolean;
      "text"?: string | number;
      "change"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "ph"?: string | number;
      "isP"?: boolean;
      "isQ"?: boolean;
    }[];
    "edHasFoot"?: boolean;
    "edFootHint"?: React.ReactNode;
    "edActs"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "w"?: string | number;
      "bg"?: string | number;
      "fg"?: string | number;
      "bd"?: string | number;
      "label"?: React.ReactNode;
    }[];
}}
export function ConfigurationTemplate({values,slots={}}:{values:ConfigurationTemplateValues;slots?:{EditorDocument?:()=>React.ReactNode;FileIcon?:(props:Record<string,unknown>)=>React.ReactNode}}){const uiText=usePrototypeText();const edModal=usePrototypeModalFocus(Boolean(values.v?.edShow));return <>
      {Boolean(values.v?.edShow) && <>
        <div aria-hidden="true" onClick={values.v?.edClose} style={{
          "position": "fixed",
          "inset": "0",
          "zIndex": "128",
          "background": "rgba(15,23,42,0.32)"
        } as CSSProperties} />
        <div ref={edModal.rootRef} onKeyDownCapture={edModal.onKeyDownCapture} onKeyDown={edModal.onKeyDown} tabIndex={-1} aria-modal="true" data-hbs-modal="ed" data-screen-label="编辑浮层" role="dialog" aria-label={uiText("编辑浮层")} style={{
          "position": "fixed",
          "left": "50%",
          "top": "50%",
          "transform": "translate(-50%,-50%)",
          "width": "min(940px,92vw)",
          "height": "min(800px,88vh)",
          "display": "flex",
          "flexDirection": "column",
          "background": "var(--surface-elevated)",
          "borderRadius": "16px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-float)",
          "zIndex": "129",
          "overflow": "hidden"
        } as CSSProperties}>
          <div style={{
            "flex": "none",
            "height": "46px",
            "display": "flex",
            "alignItems": "center",
            "gap": "9px",
            "padding": "0 14px",
            "borderBottom": "1px solid var(--border-subtle)"
          } as CSSProperties}>
            <span style={{
              "flex": "none",
              "fontSize": "13px",
              "fontWeight": "600",
              "color": "var(--text-primary)",
              "whiteSpace": "nowrap",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "maxWidth": "360px"
            } as CSSProperties}>
              {values.v?.edCrumb}
            </span>
            <span style={{
              "flex": "none",
              "height": "17px",
              "padding": "0 7px",
              "borderRadius": "5px",
              "fontSize": "10.5px",
              "lineHeight": "17px",
              "background": "var(--code-bg)",
              "color": "var(--text-tertiary)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.v?.edTag}
            </span>
            <div style={{
              "flex": "1",
              "minWidth": "8px"
            } as CSSProperties} />
            {(values.v?.edHeadActs ?? []).map((ha, index78) => <Fragment key={index78}>
              <button type="button" onClick={ha?.click} className={["hbs-configuration-132"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "25px",
                "padding": "0 11px",
                "borderRadius": "6px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "11.5px",
                "fontWeight": ha?.w,
                "color": ha?.fg,
                "background": ha?.bg,
                "border": ha?.bd,
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {ha?.label}
              </button>
            </Fragment>)}
            <button ref={edModal.closeRef} type="button" aria-label={uiText("关闭")} title={uiText("关闭")} onClick={values.v?.edClose} className={["hbs-configuration-133"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "25px",
              "height": "25px",
              "borderRadius": "6px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          {Boolean(values.v?.edHasTabs) && <>
            <div role="tablist" style={{
              "flex": "none",
              "height": "38px",
              "display": "flex",
              "alignItems": "center",
              "gap": "4px",
              "padding": "0 12px",
              "borderBottom": "1px solid var(--border-subtle)"
            } as CSSProperties}>
              {(values.v?.edTabs ?? []).map((et, index79) => <Fragment key={index79}>
                <button type="button" role="tab" aria-selected={et?.on as React.AriaAttributes["aria-selected"]} onClick={et?.click} className={["hbs-configuration-134"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "height": "30px",
                  "padding": "0 12px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "cursor": "pointer",
                  "fontSize": "12px",
                  "fontWeight": et?.weight,
                  "color": et?.fg,
                  "background": et?.bg,
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {et?.name}
                </button>
              </Fragment>)}
            </div>
          </>}
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "overflowY": "auto",
            "overflowX": "hidden"
          } as CSSProperties}>
            {Boolean(values.v?.edShowMeta) && <>
              {Boolean(values.v?.edHasNote) && <>
                <div style={{
                  "padding": "11px 14px 0"
                } as CSSProperties}>
                  <div style={{
                    "fontSize": "11.5px",
                    "lineHeight": "1.6",
                    "color": "var(--accent)",
                    "background": values.v?.edNoteBg,
                    "borderRadius": "9px",
                    "padding": "8px 11px",
                    "textWrap": "pretty"
                  } as CSSProperties}>
                    {values.v?.edNote}
                  </div>
                </div>
              </>}
              <div style={{
                "padding": "12px 14px 0"
              } as CSSProperties}>
                {(values.v?.edMetas ?? []).map((em, index80) => <Fragment key={index80}>
                  <div style={{
                    "padding": "10px 2px",
                    "borderBottom": "1px solid var(--border-subtle)"
                  } as CSSProperties}>
                    <div style={{
                      "display": "flex",
                      "alignItems": "flex-start",
                      "gap": "14px"
                    } as CSSProperties}>
                      <div style={{
                        "flex": "none",
                        "width": "96px",
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "2px"
                      } as CSSProperties}>
                        <span style={{
                          "fontSize": "11.5px",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          {em?.label}
                        </span>
                        <span style={{
                          "fontSize": "10.5px",
                          "color": em?.resColor
                        } as CSSProperties}>
                          {em?.res}
                        </span>
                      </div>
                      <div style={{
                        "flex": "1",
                        "minWidth": "0",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "8px",
                        "flexWrap": "wrap"
                      } as CSSProperties}>
                        {Boolean(em?.isArea) && <>
                          <textarea value={em?.text as React.ComponentProps<"textarea">["value"]} onChange={em?.change} placeholder={em?.ph as React.ComponentProps<"textarea">["placeholder"]} aria-label={em?.label as React.AriaAttributes["aria-label"]} className={["hbs-configuration-135"].filter(Boolean).join(' ')} style={{
                            "display": "block",
                            "flex": "1",
                            "minWidth": "180px",
                            "minHeight": "44px",
                            "resize": "vertical",
                            "borderRadius": "8px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-subtle)",
                            "outline": "none",
                            "padding": "8px 10px",
                            "fontSize": "12.5px",
                            "lineHeight": "1.7",
                            "color": "var(--text-primary)",
                            "fontFamily": em?.font
                          } as CSSProperties} />
                        </>}
                        {Boolean(em?.isLine) && <>
                          <input type={em?.inputType ?? 'text'} value={em?.text as React.ComponentProps<"input">["value"]} onChange={em?.change} placeholder={em?.ph as React.ComponentProps<"input">["placeholder"]} aria-label={em?.label as React.AriaAttributes["aria-label"]} className={["hbs-configuration-136"].filter(Boolean).join(' ')} style={{
                            "flex": "1",
                            "minWidth": "180px",
                            "height": "32px",
                            "borderRadius": "8px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-subtle)",
                            "outline": "none",
                            "padding": "0 10px",
                            "fontSize": "12.5px",
                            "color": "var(--text-primary)",
                            "fontFamily": em?.font
                          } as CSSProperties} />
                        </>}
                        {Boolean(em?.isRO) && <>
                          <span style={{
                            "flex": "1",
                            "minWidth": "120px",
                            "fontSize": "12.5px",
                            "lineHeight": "1.7",
                            "color": "var(--text-secondary)",
                            "fontFamily": em?.font,
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {em?.text}
                          </span>
                        </>}
                        {Boolean(em?.hasSegs) && <>
                          <div style={{
                            "flex": "none",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "2px"
                          } as CSSProperties}>
                            {(em?.segs ?? []).map((es, index81) => <Fragment key={index81}>
                              <button type="button" role="radio" aria-checked={es?.on as React.AriaAttributes["aria-checked"]} onClick={es?.click} style={{
                                "height": "25px",
                                "padding": "0 9px",
                                "borderRadius": "6px",
                                "display": "flex",
                                "alignItems": "center",
                                "cursor": "pointer",
                                "fontSize": "11.5px",
                                "fontWeight": es?.weight,
                                "color": es?.color,
                                "background": es?.bg,
                                "whiteSpace": "nowrap",
                                "fontFamily": em?.font
                              } as CSSProperties}>
                                {es?.name}
                              </button>
                            </Fragment>)}
                          </div>
                        </>}
                        {Boolean(em?.hasChips) && <>
                          <div style={{
                            "flex": "1",
                            "minWidth": "180px",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "4px",
                            "flexWrap": "wrap"
                          } as CSSProperties}>
                            {(em?.chips ?? []).map((ec, index82) => <Fragment key={index82}>
                              <button type="button" role="checkbox" aria-checked={ec?.on as React.AriaAttributes["aria-checked"]} onClick={ec?.click} className={["hbs-configuration-137"].filter(Boolean).join(' ')} style={{
                                "flex": "0 0 auto",
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "4px",
                                "height": "23px",
                                "padding": "0 8px",
                                "borderRadius": "6px",
                                "cursor": "pointer",
                                "fontSize": "11.5px",
                                "background": ec?.bg,
                                "color": ec?.color,
                                "border": ec?.border,
                                "boxSizing": "border-box",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {Boolean(ec?.agent) && <>
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-label={uiText("给智能体的角色槽位")} style={{
                                    "flex": "none"
                                  } as CSSProperties}>
                                    <circle cx="12" cy="12" r="3" />
                                    <path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" />
                                  </svg>
                                </>}
                                <span>
                                  {ec?.name}
                                </span>
                              </button>
                            </Fragment>)}
                          </div>
                        </>}
                        {Boolean(em?.hasInput) && <>
                          <input value={em?.inputVal as React.ComponentProps<"input">["value"]} onChange={em?.inputChange} placeholder={em?.inputPh as React.ComponentProps<"input">["placeholder"]} aria-label={em?.label as React.AriaAttributes["aria-label"]} className={["hbs-configuration-138"].filter(Boolean).join(' ')} style={{
                            "flex": "none",
                            "width": em?.inputW,
                            "height": "26px",
                            "borderRadius": "6px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-subtle)",
                            "outline": "none",
                            "padding": "0 9px",
                            "fontSize": "11.5px",
                            "color": "var(--text-primary)",
                            "fontFamily": "inherit"
                          } as CSSProperties} />
                        </>}
                        {Boolean(em?.hasTagLike) && <>
                          <div style={{
                            "flex": "1",
                            "minWidth": "180px",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "5px",
                            "flexWrap": "wrap"
                          } as CSSProperties}>
                            {(em?.tagChips ?? []).map((tc, index83) => <Fragment key={index83}>
                              <span className={["hbs-row"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "display": "flex",
                                "alignItems": "center",
                                "height": "23px",
                                "padding": "0 8px",
                                "borderRadius": "6px",
                                "fontSize": "11.5px",
                                "background": "var(--accent-soft)",
                                "color": "var(--accent)",
                                "fontFamily": em?.tagFont,
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                <span>
                                  {tc?.name}
                                </span>
                                <button type="button" aria-label={tc?.aria as React.AriaAttributes["aria-label"]} onClick={tc?.remove} className={["hbs-chipx", "hbs-configuration-139"].filter(Boolean).join(' ')} style={{
                                  "flex": "none",
                                  "height": "14px",
                                  "borderRadius": "4px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "justifyContent": "center",
                                  "cursor": "pointer",
                                  "color": "currentColor"
                                } as CSSProperties}>
                                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                                    <path d="M18 6 6 18M6 6l12 12" />
                                  </svg>
                                </button>
                              </span>
                            </Fragment>)}
                            {Boolean(em?.hasTagPicker) && <>
                              <div data-pop={em?.tagPicker?.popKey} style={{
                                "position": "relative",
                                "flex": "none"
                              } as CSSProperties}>
                                <button type="button" onClick={em?.tagPicker?.openClick} aria-expanded={em?.tagPicker?.open as React.AriaAttributes["aria-expanded"]} aria-label={uiText("从名单里添加工具")} className={["hbs-configuration-140"].filter(Boolean).join(' ')} style={{
                                  "width": "23px",
                                  "height": "23px",
                                  "borderRadius": "6px",
                                  "border": "1px dashed var(--border-strong)",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "justifyContent": "center",
                                  "cursor": "pointer",
                                  "color": "var(--text-tertiary)",
                                  "boxSizing": "border-box"
                                } as CSSProperties}>
                                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                                    <path d="M12 5v14M5 12h14" />
                                  </svg>
                                </button>
                                {Boolean(em?.tagPicker?.open) && <>
                                  <AnchoredPopup initialFocus="input:not(:disabled), textarea:not(:disabled)" role="dialog" aria-label={uiText("添加哪个工具")} style={{
                                    "position": "absolute",
                                    "left": "0",
                                    "top": "calc(100% + 5px)",
                                    "width": "268px",
                                    "background": "var(--surface-elevated)",
                                    "border": "1px solid var(--border-subtle)",
                                    "borderRadius": "12px",
                                    "boxShadow": "var(--shadow-pop)",
                                    "padding": "6px",
                                    "zIndex": "46"
                                  } as CSSProperties}>
                                    <input value={em?.tagPicker?.q as React.ComponentProps<"input">["value"]} onChange={em?.tagPicker?.qInput} placeholder={uiText("搜索工具")} aria-label={uiText("搜索工具")} autoFocus={true as React.ComponentProps<"input">["autoFocus"]} style={{
                                      "display": "block",
                                      "width": "100%",
                                      "height": "28px",
                                      "borderRadius": "7px",
                                      "background": "var(--surface-2)",
                                      "border": "1px solid var(--border-subtle)",
                                      "outline": "none",
                                      "padding": "0 9px",
                                      "fontSize": "12px",
                                      "color": "var(--text-primary)",
                                      "fontFamily": "inherit",
                                      "boxSizing": "border-box"
                                    } as CSSProperties} />
                                    <div style={{
                                      "maxHeight": "236px",
                                      "overflowY": "auto",
                                      "marginTop": "4px"
                                    } as CSSProperties}>
                                      {(em?.tagPicker?.groups ?? []).map((tg, index84) => <Fragment key={index84}>
                                        <div>
                                          <div style={{
                                            "fontSize": "10.5px",
                                            "color": "var(--text-faint)",
                                            "padding": "6px 8px 2px 8px"
                                          } as CSSProperties}>
                                            {tg?.extName}
                                          </div>
                                          {(tg?.rows ?? []).map((tr, index85) => <Fragment key={index85}>
                                            <button type="button" role="menuitemcheckbox" aria-checked={tr?.active as React.AriaAttributes["aria-checked"]} onClick={tr?.click} className={["hbs-configuration-141"].filter(Boolean).join(' ')} style={{
                                              "display": "flex",
                                              "alignItems": "baseline",
                                              "gap": "8px",
                                              "width": "100%",
                                              "minHeight": "28px",
                                              "padding": "2px 8px",
                                              "borderRadius": "6px",
                                              "cursor": "pointer",
                                              "fontSize": "12px",
                                              "color": tr?.rowColor
                                            } as CSSProperties}>
                                              <span style={{
                                                "flex": "none",
                                                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                                              } as CSSProperties}>
                                                {tr?.name}
                                              </span>
                                              <span style={{
                                                "flex": "1",
                                                "minWidth": "0",
                                                "textAlign": "left",
                                                "fontSize": "10.5px",
                                                "color": "var(--text-faint)",
                                                "overflow": "hidden",
                                                "textOverflow": "ellipsis",
                                                "whiteSpace": "nowrap"
                                              } as CSSProperties}>
                                                {tr?.desc}
                                              </span>
                                              <span style={{
                                                "flex": "none",
                                                "fontSize": "11px"
                                              } as CSSProperties}>
                                                {tr?.tick}
                                              </span>
                                            </button>
                                          </Fragment>)}
                                        </div>
                                      </Fragment>)}
                                      {Boolean(em?.tagPicker?.noHit) && <>
                                        <div style={{
                                          "display": "flex",
                                          "alignItems": "center",
                                          "height": "36px",
                                          "padding": "0 8px",
                                          "fontSize": "11.5px",
                                          "color": "var(--text-faint)"
                                        } as CSSProperties}>
                                          {uiText("没有匹配的工具")}
                                        </div>
                                      </>}
                                    </div>
                                  </AnchoredPopup>
                                </>}
                              </div>
                            </>}
                            {Boolean(em?.hasTagInput) && <>
                              <input value={em?.tagInput?.value as React.ComponentProps<"input">["value"]} onChange={em?.tagInput?.change} onKeyDown={em?.tagInput?.key} placeholder={em?.tagInput?.ph as React.ComponentProps<"input">["placeholder"]} aria-label={uiText("加一个触发词")} className={["hbs-configuration-142"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "width": em?.tagInput?.w,
                                "height": "23px",
                                "borderRadius": "6px",
                                "background": "var(--surface-2)",
                                "border": "1px dashed var(--border-strong)",
                                "outline": "none",
                                "padding": "0 8px",
                                "fontSize": "11.5px",
                                "color": "var(--text-primary)",
                                "fontFamily": "inherit",
                                "boxSizing": "border-box"
                              } as CSSProperties} />
                            </>}
                            {Boolean(em?.tagEmptyOn) && <>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11px",
                                "color": "var(--text-faint)"
                              } as CSSProperties}>
                                {em?.tagEmpty}
                              </span>
                            </>}
                          </div>
                        </>}
                      </div>
                      <span style={{
                        "flex": "none",
                        "width": "78px",
                        "textAlign": "right",
                        "fontSize": "11.5px",
                        "color": "var(--text-secondary)",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontVariantNumeric": "tabular-nums"
                      } as CSSProperties}>
                        {em?.tok}
                      </span>
                    </div>
                    {Boolean(em?.hasHint) && <>
                      <div style={{
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "2px",
                        "padding": "7px 78px 1px 110px"
                      } as CSSProperties}>
                        {(em?.hintLines ?? []).map((hl, index86) => <Fragment key={index86}>
                          <span style={{
                            "fontSize": "11px",
                            "lineHeight": "1.65",
                            "color": "var(--text-faint)",
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {hl?.t}
                          </span>
                        </Fragment>)}
                      </div>
                    </>}
                  </div>
                </Fragment>)}
              </div>
              {Boolean(values.v?.edHasFiles) && <>
                <div style={{
                  "padding": "16px 16px 26px"
                } as CSSProperties}>
                  <div style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "8px",
                    "paddingBottom": "8px"
                  } as CSSProperties}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                      "flex": "none"
                    } as CSSProperties}>
                      <path d="M13.234 20.252 21 12.3a2.83 2.83 0 0 0 0-4 2.83 2.83 0 0 0-4 0l-8.94 9.06a4.24 4.24 0 0 0 0 6 4.24 4.24 0 0 0 6 0l8.24-8.35" />
                    </svg>
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "fontSize": "11.5px",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      {uiText("附带文件")}
                    </span>
                    <span style={{
                      "flex": "none",
                      "fontSize": "11.5px",
                      "color": "var(--text-faint)"
                    } as CSSProperties}>
                      {values.v?.edFilesMeta}
                    </span>
                  </div>
                  <div style={{
                    "display": "flex",
                    "flexDirection": "column",
                    "gap": "1px"
                  } as CSSProperties}>
                    {(values.v?.edFiles ?? []).map((ef, index87) => <Fragment key={index87}>
                      <button type="button" onClick={ef?.click} className={["hbs-configuration-143"].filter(Boolean).join(' ')} style={{
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "10px",
                        "height": "32px",
                        "padding": "0 9px",
                        "borderRadius": "7px",
                        "cursor": "pointer",
                        "textAlign": "left",
                        "background": "transparent",
                        "border": "none",
                        "width": "100%"
                      } as CSSProperties}>
                        <span style={{
                          "flex": "1",
                          "minWidth": "0",
                          "fontSize": "12.5px",
                          "color": "var(--text-primary)",
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                          "overflow": "hidden",
                          "textOverflow": "ellipsis",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {ef?.name}
                        </span>
                        <span style={{
                          "flex": "none",
                          "fontSize": "11px",
                          "color": "var(--text-faint)",
                          "fontVariantNumeric": "tabular-nums"
                        } as CSSProperties}>
                          {ef?.size}
                        </span>
                      </button>
                    </Fragment>)}
                  </div>
                  <button type="button" onClick={values.v?.edFileAdd} className={["hbs-configuration-144"].filter(Boolean).join(' ')} style={{
                    "display": "flex",
                    "alignItems": "center",
                    "height": "30px",
                    "marginTop": "3px",
                    "padding": "0 9px",
                    "borderRadius": "7px",
                    "cursor": "pointer",
                    "fontSize": "11.5px",
                    "color": "var(--text-secondary)",
                    "background": "transparent",
                    "border": "1px dashed var(--border-strong)"
                  } as CSSProperties}>
                    {uiText("＋ 添加文件")}
                  </button>
                  <div style={{
                    "display": "flex",
                    "flexDirection": "column",
                    "gap": "2px",
                    "paddingTop": "9px"
                  } as CSSProperties}>
                    {(values.v?.edFilesHint ?? []).map((fh, index88) => <Fragment key={index88}>
                      <span style={{
                        "fontSize": "11px",
                        "lineHeight": "1.65",
                        "color": "var(--text-faint)",
                        "textWrap": "pretty"
                      } as CSSProperties}>
                        {fh?.t}
                      </span>
                    </Fragment>)}
                  </div>
                </div>
              </>}
            </>}
            {Boolean(values.v?.edShowDoc) && <>
              <div style={{
                "maxWidth": "640px",
                "margin": "0 auto",
                "padding": "18px 0 26px"
              } as CSSProperties}>
                {slots.EditorDocument ? slots.EditorDocument() : (values.v?.edDoc ?? []).map((db, index89) => <Fragment key={index89}>
                  <div className={["hbs-block"].filter(Boolean).join(' ')} style={{
                    "display": "flex",
                    "alignItems": "flex-start",
                    "gap": "0"
                  } as CSSProperties}>
                    <div data-reveal="row" style={{
                      "flex": "none",
                      "width": "14px",
                      "paddingTop": "9px",
                      "opacity": "0.55",
                      "transition": "opacity 140ms ease"
                    } as CSSProperties}>
                      <svg width="8" height="12" viewBox="0 0 8 12" fill="var(--text-faint)">
                        <circle cx="2" cy="2" r="1" />
                        <circle cx="6" cy="2" r="1" />
                        <circle cx="2" cy="6" r="1" />
                        <circle cx="6" cy="6" r="1" />
                        <circle cx="2" cy="10" r="1" />
                        <circle cx="6" cy="10" r="1" />
                      </svg>
                    </div>
                    <div style={{
                      "flex": "1",
                      "minWidth": "0"
                    } as CSSProperties}>
                      {Boolean(db?.isUL) && <>
                        <div style={{
                          "padding": "2px 0 8px"
                        } as CSSProperties}>
                          {(db?.items ?? []).map((di, index90) => <Fragment key={index90}>
                            <div style={{
                              "display": "flex",
                              "alignItems": "baseline",
                              "gap": "9px"
                            } as CSSProperties}>
                              <span style={{
                                "flex": "none",
                                "fontSize": "13px",
                                "color": "var(--text-faint)"
                              } as CSSProperties}>
                                {"·"}
                              </span>
                              <input value={di?.text as React.ComponentProps<"input">["value"]} onChange={di?.change} readOnly={db?.ro as React.ComponentProps<"input">["readOnly"]} aria-label={uiText("列表项")} className={["hbs-configuration-145"].filter(Boolean).join(' ')} style={{
                                "flex": "1",
                                "minWidth": "0",
                                "height": "28px",
                                "border": "none",
                                "background": "transparent",
                                "outline": "none",
                                "fontSize": "13px",
                                "color": "var(--text-primary)",
                                "fontFamily": "inherit"
                              } as CSSProperties} />
                            </div>
                          </Fragment>)}
                        </div>
                      </>}
                      {Boolean(db?.isH) && <>
                        <textarea value={db?.text as React.ComponentProps<"textarea">["value"]} onChange={db?.change} readOnly={db?.ro as React.ComponentProps<"textarea">["readOnly"]} placeholder={(db?.ph ?? uiText('模块正文')) as React.ComponentProps<"textarea">["placeholder"]} aria-label={uiText("标题块")} className={["hbs-configuration-146"].filter(Boolean).join(' ')} style={{
                          "display": "block",
                          "width": "100%",
                          "minHeight": "34px",
                          "fieldSizing": "content",
                          "resize": "none",
                          "border": "none",
                          "background": "transparent",
                          "outline": "none",
                          "padding": "5px 0 3px",
                          "fontSize": "15px",
                          "fontWeight": "600",
                          "lineHeight": "1.5",
                          "color": "var(--text-primary)",
                          "fontFamily": "inherit"
                        } as CSSProperties} />
                      </>}
                      {Boolean(db?.isP) && <>
                        <textarea value={db?.text as React.ComponentProps<"textarea">["value"]} onChange={db?.change} readOnly={db?.ro as React.ComponentProps<"textarea">["readOnly"]} placeholder={(db?.ph ?? uiText('模块正文')) as React.ComponentProps<"textarea">["placeholder"]} aria-label={uiText("段落块")} className={["hbs-configuration-147"].filter(Boolean).join(' ')} style={{
                          "display": "block",
                          "width": "100%",
                          "minHeight": "32px",
                          "fieldSizing": "content",
                          "resize": "none",
                          "border": "none",
                          "background": "transparent",
                          "outline": "none",
                          "padding": "4px 0",
                          "fontSize": "13px",
                          "lineHeight": "1.85",
                          "color": "var(--text-secondary)",
                          "fontFamily": "inherit"
                        } as CSSProperties} />
                      </>}
                      {Boolean(db?.isQ) && <>
                        <div style={{
                          "borderLeft": "2px solid var(--accent)",
                          "paddingLeft": "11px",
                          "margin": "4px 0 8px"
                        } as CSSProperties}>
                          <textarea value={db?.text as React.ComponentProps<"textarea">["value"]} onChange={db?.change} readOnly={db?.ro as React.ComponentProps<"textarea">["readOnly"]} aria-label={uiText("引用块")} className={["hbs-configuration-148"].filter(Boolean).join(' ')} style={{
                            "display": "block",
                            "width": "100%",
                            "minHeight": "32px",
                            "fieldSizing": "content",
                            "resize": "none",
                            "border": "none",
                            "background": "transparent",
                            "outline": "none",
                            "padding": "2px 0",
                            "fontSize": "13px",
                            "lineHeight": "1.85",
                            "color": "var(--text-tertiary)",
                            "fontFamily": "inherit"
                          } as CSSProperties} />
                        </div>
                      </>}
                    </div>
                  </div>
                </Fragment>)}
              </div>
            </>}
          </div>
          {Boolean(values.v?.edHasFoot) && <>
            <div style={{
              "flex": "none",
              "height": "52px",
              "display": "flex",
              "alignItems": "center",
              "gap": "9px",
              "padding": "0 14px",
              "borderTop": "1px solid var(--border-subtle)"
            } as CSSProperties}>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "11.5px",
                "color": "var(--text-faint)",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {values.v?.edFootHint}
              </span>
              {(values.v?.edActs ?? []).map((ea, index91) => <Fragment key={index91}>
                <button type="button" onClick={ea?.click} className={["hbs-configuration-149"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "height": "28px",
                  "padding": "0 14px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "cursor": "pointer",
                  "whiteSpace": "nowrap",
                  "fontSize": "12px",
                  "fontWeight": ea?.w,
                  "background": ea?.bg,
                  "color": ea?.fg,
                  "border": ea?.bd
                } as CSSProperties}>
                  {ea?.label}
                </button>
              </Fragment>)}
            </div>
          </>}
        </div>
      </>}
</>
}
