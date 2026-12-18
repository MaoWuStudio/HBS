// SPDX-License-Identifier: MPL-2.0
/** Remaining Host-owned ledger presentation. Browser and terminal UI belong to installed packages. */
import {usePrototypeText} from '@/i18n/usePrototypeText'
import {Fragment,type CSSProperties} from 'react'
import type * as React from 'react'
import './WorkbenchSurfaceTemplate.css'
export type WorkbenchSurfaceTemplateValues={
  "isLedger"?: boolean;
  "ledgerHasData"?: boolean;
  "ledgerHead"?: React.ReactNode;
  "segs"?: readonly {
    "w"?: string | number;
    "c"?: string | number;
    "name"?: React.ReactNode;
    "tok"?: React.ReactNode;
  }[];
  "ledgerTick"?: string | number;
  "entries"?: readonly {
    "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "p1"?: string | number;
    "p2"?: string | number;
    "name"?: string | number;
    "sub"?: string | number;
    "tok"?: React.ReactNode;
    "rot"?: string | number;
    "open"?: boolean;
    "kids"?: readonly {
      "op"?: string | number;
      "name"?: React.ReactNode;
      "tagged"?: boolean;
      "tag"?: React.ReactNode;
      "peek"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "peekLabel"?: React.ReactNode;
      "tokColor"?: string | number;
      "tok"?: React.ReactNode;
    }[];
  }[];
  "tidyCtx"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ledgerIsEmpty"?: boolean;
}
export interface WorkbenchSurfaceTemplateSlots{LedgerOriginal?:React.ReactNode}
export function WorkbenchSurfaceTemplate({values,slots={}}:{values:WorkbenchSurfaceTemplateValues;slots?:WorkbenchSurfaceTemplateSlots}){const uiText=usePrototypeText();return <>
    <div style={{
      "height": "100%",
      "minHeight": "0",
      "display": "flex",
      "flexDirection": "column",
      "background": "var(--surface-1)",
      "fontFamily": "var(--font-family, 'Inter','Segoe UI','PingFang SC','Microsoft YaHei',-apple-system,sans-serif)",
      "fontSize": "13px",
      "color": "var(--text-primary)"
    } as CSSProperties}>
      {Boolean(values.isLedger) && <>
        {Boolean(values.ledgerHasData) && <>
          <div style={{
            "flex": "none",
            "padding": "14px 16px",
            "borderBottom": "1px solid var(--border-subtle)"
          } as CSSProperties}>
            <div style={{
              "display": "flex",
              "alignItems": "baseline",
              "gap": "8px"
            } as CSSProperties}>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "12.5px",
                "color": "var(--text-primary)"
              } as CSSProperties}>
                {uiText("上下文占用")}
              </span>
              <span style={{
                "flex": "none",
                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                "fontSize": "11.5px",
                "color": "var(--text-secondary)"
              } as CSSProperties}>
                {values.ledgerHead}
              </span>
            </div>
            <div style={{
              "position": "relative",
              "marginTop": "9px"
            } as CSSProperties}>
              <div style={{
                "display": "flex",
                "height": "8px",
                "borderRadius": "4px",
                "overflow": "hidden",
                "background": "var(--surface-2)"
              } as CSSProperties}>
                {(values.segs ?? []).map((g, index1) => <Fragment key={index1}>
                  <div style={{
                    "flex": "none",
                    "width": g?.w,
                    "background": g?.c
                  } as CSSProperties} />
                </Fragment>)}
              </div>
              {values.ledgerTick !== undefined && <div style={{
                "position": "absolute",
                "top": "-2px",
                "bottom": "-2px",
                "left": values.ledgerTick,
                "width": "1.5px",
                "borderRadius": "1px",
                "background": "var(--warning-text)"
              } as CSSProperties} />}
            </div>
            <div style={{
              "display": "grid",
              "gridTemplateColumns": "repeat(auto-fit,minmax(132px,1fr))",
              "gap": "5px 16px",
              "marginTop": "11px"
            } as CSSProperties}>
              {(values.segs ?? []).map((g, index2) => <Fragment key={index2}>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "6px",
                  "minWidth": "0"
                } as CSSProperties}>
                  <span style={{
                    "flex": "none",
                    "width": "6px",
                    "height": "6px",
                    "borderRadius": "50%",
                    "background": g?.c
                  } as CSSProperties} />
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "11px",
                    "color": "var(--text-tertiary)",
                    "whiteSpace": "nowrap",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis"
                  } as CSSProperties}>
                    {g?.name}
                  </span>
                  <span style={{
                    "flex": "none",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "11px",
                    "color": "var(--text-faint)"
                  } as CSSProperties}>
                    {g?.tok}
                  </span>
                </div>
              </Fragment>)}
            </div>
          </div>
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "overflowY": "auto"
          } as CSSProperties}>
            {(values.entries ?? []).map((e, index3) => <Fragment key={index3}>
              <div style={{
                "borderBottom": "1px solid var(--border-subtle)"
              } as CSSProperties}>
                <button type="button" onClick={e?.toggle} className={["hbs-workbenchsurface-5"].filter(Boolean).join(' ')} style={{
                  "display": "flex",
                  "width": "100%",
                  "alignItems": "center",
                  "gap": "9px",
                  "height": "36px",
                  "padding": "0 12px 0 16px",
                  "textAlign": "left",
                  "cursor": "pointer"
                } as CSSProperties}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d={e?.p1 as React.ComponentProps<"path">["d"]} />
                    <path d={e?.p2 as React.ComponentProps<"path">["d"]} />
                  </svg>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)",
                    "whiteSpace": "nowrap",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis"
                  } as CSSProperties}>
                    {(e?.name ?? '') + " "}
                    <span style={{
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      {"· " + (e?.sub ?? '')}
                    </span>
                  </span>
                  <span style={{
                    "flex": "none",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "11.5px",
                    "color": "var(--text-secondary)"
                  } as CSSProperties}>
                    {e?.tok}
                  </span>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none",
                    "transform": e?.rot
                  } as CSSProperties}>
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                </button>
                {Boolean(e?.open) && <>
                  <div style={{
                    "padding": "0 0 7px"
                  } as CSSProperties}>
                    {(e?.kids ?? []).map((k, index4) => <Fragment key={index4}>
                      <div data-peekrow="1" className={["hbs-workbenchsurface-6"].filter(Boolean).join(' ')} style={{
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "8px",
                        "minHeight": "26px",
                        "padding": "0 12px 0 32px",
                        "opacity": k?.op
                      } as CSSProperties}>
                        <span style={{
                          "flex": "none",
                          "width": "4px",
                          "height": "4px",
                          "borderRadius": "50%",
                          "background": "var(--text-faint)"
                        } as CSSProperties} />
                        <span style={{
                          "flex": "0 1 auto",
                          "minWidth": "0",
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                          "fontSize": "11.5px",
                          "color": "var(--text-secondary)",
                          "whiteSpace": "nowrap",
                          "overflow": "hidden",
                          "textOverflow": "ellipsis"
                        } as CSSProperties}>
                          {k?.name}
                        </span>
                        {Boolean(k?.tagged) && <>
                          <span style={{
                            "flex": "none",
                            "height": "15px",
                            "lineHeight": "15px",
                            "padding": "0 5px",
                            "borderRadius": "4px",
                            "background": "var(--warning-soft)",
                            "color": "var(--warning-text)",
                            "fontSize": "10.5px",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {k?.tag}
                          </span>
                        </>}
                        <div style={{
                          "flex": "1",
                          "minWidth": "6px"
                        } as CSSProperties} />
                        {Boolean(k?.peek) && <>
                          <button type="button" data-peek="1" onClick={k?.peek} style={{
                            "display": "inline-block",
                            "flex": "none",
                            "fontSize": "11px",
                            "color": "var(--accent)",
                            "cursor": "pointer",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                              {k?.peekLabel ?? uiText("查看原文")}
                          </button>
                        </>}
                        <span style={{
                          "flex": "none",
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                          "fontSize": "11px",
                          "color": k?.tokColor
                        } as CSSProperties}>
                          {k?.tok}
                        </span>
                      </div>
                    </Fragment>)}
                  </div>
                </>}
              </div>
            </Fragment>)}
          </div>
          <div style={{
            "flex": "none",
            "height": "40px",
            "display": "flex",
            "alignItems": "center",
            "gap": "8px",
            "padding": "0 12px 0 16px",
            "borderTop": "1px solid var(--border-subtle)"
          } as CSSProperties}>
            <div style={{
              "flex": "1",
              "minWidth": "6px"
            } as CSSProperties} />
            <button type="button" onClick={values.tidyCtx} className={["hbs-workbenchsurface-9"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "height": "26px",
              "padding": "0 12px",
              "borderRadius": "7px",
              "background": "var(--accent)",
              "color": "var(--accent-contrast)",
              "fontSize": "12px",
              "display": "flex",
              "alignItems": "center",
              "cursor": "pointer",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {uiText("整理上下文")}
            </button>
          </div>
        </>}
        {Boolean(values.ledgerIsEmpty) && <>
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "display": "flex",
            "flexDirection": "column",
            "alignItems": "center",
            "justifyContent": "center",
            "gap": "9px",
            "padding": "30px 22px"
          } as CSSProperties}>
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
            </svg>
            <span style={{
              "fontSize": "13px",
              "color": "var(--text-secondary)"
            } as CSSProperties}>
              {uiText("新会话还没有累积上下文")}
            </span>
            <span style={{
              "fontSize": "11.5px",
              "color": "var(--text-faint)",
              "textAlign": "center",
              "lineHeight": "1.6",
              "textWrap": "pretty"
            } as CSSProperties}>
              {uiText("发出第一条消息后，这里会显示模型实际看到的内容")}
            </span>
          </div>
        </>}
      </>}
    </div>{slots.LedgerOriginal}</>
}
