// SPDX-License-Identifier: MPL-2.0
import { Fragment, type CSSProperties } from 'react'
import type * as React from 'react'
import { usePrototypeText } from '../environment'
import './CompactDiffTemplate.css'
export type WorkbenchDockTemplateValues = {
"panelIsDiff"?: boolean;
"diffCrumbPath"?: string | number;
"diffHasSelection"?: boolean;
"diffNoSelection"?: boolean;
"diffShowWork"?: boolean;
"hunkPos"?: React.ReactNode;
"showDiffMore"?: boolean;
"moreDiffActions"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
"panelPickFile"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
"panelDiffName"?: React.ReactNode;
"panelDiffPos"?: React.ReactNode;
"prevHunk"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
"nextHunk"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
"discardFile"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
"acceptFile"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
"panelHunks"?: readonly {
    "opacity"?: string | number;
    "range"?: React.ReactNode;
    "src"?: string | number;
    "session"?: string | number;
    "actionable"?: boolean;
    "accept"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "discard"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "lines"?: readonly {
      "newNum"?: React.ReactNode;
      "bg"?: string | number;
      "bar"?: string | number;
      "signColor"?: string | number;
      "sign"?: React.ReactNode;
      "tokens"?: readonly {
        "c"?: string | number;
        "s"?: React.ReactNode;
      }[];
    }[];
  }[];
"diffOutText"?: React.ReactNode;
"diffCommitClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
"codeRowMin"?: string | number;
"codeWhite"?: CSSProperties["whiteSpace"];
"codeBreak"?: CSSProperties["overflowWrap"];
"gutterStick"?: CSSProperties["position"];
"gutterBg"?: string | number;

}
export function WorkbenchPanelDiffRow({
  values
}: {
  values: WorkbenchDockTemplateValues;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="工作面 变更行" style={{
      "height": "32px",
      "flex": "none",
      "display": "flex",
      "alignItems": "center",
      "gap": "6px",
      "padding": "0 10px",
      "borderBottom": "1px solid var(--border-subtle)",
      "overflow": "hidden"
    } as CSSProperties}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
        "flex": "none"
      } as CSSProperties}>
        <circle cx="18" cy="18" r="3" />
        <circle cx="6" cy="6" r="3" />
        <path d="M13 6h3a2 2 0 0 1 2 2v7" />
        <path d="M11 18H8a2 2 0 0 1-2-2V9" />
      </svg>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "5px",
        "flex": "1",
        "minWidth": "0",
        "overflow": "hidden"
      } as CSSProperties}>
        {Boolean(values.diffNoSelection) && <>
          <span style={{
            "fontSize": "12px",
            "color": "var(--text-primary)",
            "fontWeight": "500",
            "whiteSpace": "nowrap",
            "overflow": "hidden",
            "textOverflow": "ellipsis"
          } as CSSProperties}>
            {values.panelDiffName}
          </span>
        </>}
        {Boolean(values.diffHasSelection) && <>
          <button type="button" aria-label={uiText("切换文件")} title={values.diffCrumbPath as React.ComponentProps<"button">["title"]} onClick={values.panelPickFile} className={["hbs-panelrow-15"].filter(Boolean).join(' ')} style={{
            "flex": "1",
            "minWidth": "0",
            "height": "22px",
            "padding": "0 5px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "gap": "5px",
            "cursor": "pointer"
          } as CSSProperties}>
            <span style={{
              "minWidth": "0",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "whiteSpace": "nowrap",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "12px",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {values.panelDiffName}
            </span>
            <span style={{
              "flex": "none",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "color": "var(--text-faint)"
            } as CSSProperties}>
              {values.panelDiffPos}
            </span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        </>}
      </div>
      {Boolean(values.diffShowWork) && <>
      <span title={uiText("已修改")} style={{
        "flex": "none",
        "height": "15px",
        "padding": "0 5px",
        "borderRadius": "4px",
        "display": "flex",
        "alignItems": "center",
        "fontSize": "10px",
        "fontWeight": "600",
        "color": "var(--warning-text)",
        "background": "var(--warning-soft)"
      } as CSSProperties}>
        {"M"}
      </span>
      </>}
      <div style={{
        "flex": "none",
        "width": "6px"
      } as CSSProperties} />
      {Boolean(values.diffShowWork) && <>
      {/* 与母版的出入：「并排 / 内联」不放在这条行里，改进「更多」菜单。停靠面板才 420px，这两颗占 96px 会把行尾的「采纳」顶出去被裁掉；而按形态藏起来又回到了两套结构（PROMPT-W5轮）。 */}
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "2px",
        "flex": "none",
        "marginLeft": "6px"
      } as CSSProperties}>
        <button type="button" aria-label={uiText("上一处变更")} title={uiText("上一处变更")} onClick={values.prevHunk} className={["hbs-panelrow-10"].filter(Boolean).join(' ')} style={{
          "width": "22px",
          "height": "22px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="m18 15-6-6-6 6" />
          </svg>
        </button>
        <span style={{
          "fontSize": "11.5px",
          "color": "var(--text-tertiary)",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "padding": "0 1px"
        } as CSSProperties}>
          {values.hunkPos}
        </span>
        <button type="button" aria-label={uiText("下一处变更")} title={uiText("下一处变更")} onClick={values.nextHunk} className={["hbs-panelrow-11"].filter(Boolean).join(' ')} style={{
          "width": "22px",
          "height": "22px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
      <span style={{
        "flex": "none",
        "width": "1px",
        "height": "14px",
        "background": "var(--border-subtle)",
        "margin": "0 6px"
      } as CSSProperties} />
      <button type="button" onClick={values.discardFile} title={uiText("丢弃整个文件的变更")} className={["hbs-panelrow-12"].filter(Boolean).join(' ')} style={{
        "flex": "none",
        "height": "22px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "display": "flex",
        "alignItems": "center",
        "fontSize": "12px",
        "cursor": "pointer",
        "color": "var(--text-secondary)"
      } as CSSProperties}>
        {uiText("丢弃")}
      </button>
      <button type="button" onClick={values.acceptFile} title={uiText("采纳整个文件的变更")} className={["hbs-panelrow-13"].filter(Boolean).join(' ')} style={{
        "flex": "none",
        "height": "22px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "display": "flex",
        "alignItems": "center",
        "fontSize": "12px",
        "fontWeight": "500",
        "cursor": "pointer",
        "background": "var(--accent)",
        "color": "var(--accent-contrast)",
        "marginLeft": "4px"
      } as CSSProperties}>
        {uiText("采纳")}
      </button>
      {Boolean(values.showDiffMore) && <>
        <button type="button" aria-label={uiText("更多")} title={uiText("更多")} onClick={values.moreDiffActions} className={["hbs-panelrow-14"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "22px",
          "height": "22px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "marginLeft": "2px"
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <circle cx="12" cy="12" r="1" />
            <circle cx="19" cy="12" r="1" />
            <circle cx="5" cy="12" r="1" />
          </svg>
        </button>
      </>}
      </>}
    </div>
  </>;
}


export function CompactDiffTemplate({values,floating=false}:{values:WorkbenchDockTemplateValues;floating?:boolean}) { const uiText=usePrototypeText(); return floating ? <>{Boolean(values.panelIsDiff) && <>
        <div style={{
          "flex": "none",
          "height": "32px",
          "display": "flex",
          "alignItems": "center",
          "gap": "6px",
          "padding": "0 10px",
          "borderBottom": "1px solid var(--border-subtle)"
        } as CSSProperties}>
          <button type="button" onClick={values.panelPickFile} title={uiText("切换文件")} className={["hbs-workbenchfloat-7"].filter(Boolean).join(' ')} style={{
            "minWidth": "0",
            "display": "flex",
            "alignItems": "center",
            "gap": "5px",
            "height": "22px",
            "padding": "0 6px",
            "borderRadius": "6px",
            "cursor": "pointer"
          } as CSSProperties}>
            <span style={{
              "minWidth": "0",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "whiteSpace": "nowrap",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "12px",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {values.panelDiffName}
            </span>
            <span style={{
              "flex": "none",
              "fontSize": "11px",
              "color": "var(--text-faint)"
            } as CSSProperties}>
              {values.panelDiffPos}
            </span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <div style={{
            "flex": "1",
            "minWidth": "4px"
          } as CSSProperties} />
          <button type="button" aria-label={uiText("上一个变更块")} title={uiText("上一个变更块")} onClick={values.prevHunk} className={["hbs-workbenchfloat-8"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "22px",
            "height": "22px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="m18 15-6-6-6 6" />
            </svg>
          </button>
          <button type="button" aria-label={uiText("下一个变更块")} title={uiText("下一个变更块")} onClick={values.nextHunk} className={["hbs-workbenchfloat-9"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "22px",
            "height": "22px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <button type="button" onClick={values.discardFile} className={["hbs-workbenchfloat-10"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "height": "22px",
            "padding": "0 8px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "cursor": "pointer",
            "fontSize": "11.5px",
            "color": "var(--text-secondary)"
          } as CSSProperties}>
            {uiText("丢弃")}
          </button>
          <button type="button" onClick={values.acceptFile} className={["hbs-workbenchfloat-11"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "height": "22px",
            "padding": "0 8px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "cursor": "pointer",
            "fontSize": "11.5px",
            "color": "var(--accent)"
          } as CSSProperties}>
            {uiText("采纳")}
          </button>
        </div>
        <div data-panel-hunks="" style={{
          "flex": "1",
          "minHeight": "0",
          "overflowY": "auto"
        } as CSSProperties}>
          {(values.panelHunks ?? []).map((h, index2) => <Fragment key={index2}>
            <div className={["hbs-block"].filter(Boolean).join(' ')} style={{
              "borderBottom": "1px solid var(--border-subtle)",
              "opacity": h?.opacity
            } as CSSProperties}>
              <div style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "7px",
                "height": "26px",
                "padding": "0 10px"
              } as CSSProperties}>
                <span style={{
                  "flex": "none",
                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                  "fontSize": "11px",
                  "color": "var(--text-faint)"
                } as CSSProperties}>
                  {h?.range}
                </span>
                <span style={{
                  "flex": "1",
                  "minWidth": "0",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis",
                  "whiteSpace": "nowrap",
                  "fontSize": "11px",
                  "color": "var(--text-faint)"
                } as CSSProperties}>
                  {uiText("来自 ") + (h?.src ?? '') + (h?.session ? uiText(" · 会话「") + h.session + "」" : '')}
                </span>
                {Boolean(h?.actionable) && <>
                  <div className={["hbs-handle"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "2px"
                  } as CSSProperties}>
                    <button type="button" onClick={h?.accept} className={["hbs-workbenchfloat-12"].filter(Boolean).join(' ')} style={{
                      "height": "20px",
                      "padding": "0 7px",
                      "borderRadius": "6px",
                      "display": "flex",
                      "alignItems": "center",
                      "fontSize": "11px",
                      "cursor": "pointer",
                      "color": "var(--accent)"
                    } as CSSProperties}>
                      {uiText("采纳")}
                    </button>
                    <button type="button" onClick={h?.discard} className={["hbs-workbenchfloat-13"].filter(Boolean).join(' ')} style={{
                      "height": "20px",
                      "padding": "0 7px",
                      "borderRadius": "6px",
                      "display": "flex",
                      "alignItems": "center",
                      "fontSize": "11px",
                      "cursor": "pointer",
                      "color": "var(--text-secondary)"
                    } as CSSProperties}>
                      {uiText("丢弃")}
                    </button>
                  </div>
                </>}
              </div>
              {(h?.lines ?? []).map((ln, index3) => <Fragment key={index3}>
                <div style={{
                  "display": "flex",
                  "alignItems": "stretch",
                  "minHeight": "20px"
                } as CSSProperties}>
                  <div style={{
                    "flex": "none",
                    "width": "30px",
                    "paddingRight": "6px",
                    "textAlign": "right",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "11px",
                    "lineHeight": "1.6",
                    "color": "var(--text-faint)",
                    "userSelect": "none"
                  } as CSSProperties}>
                    {ln?.newNum}
                  </div>
                  <div style={{
                    "flex": "1",
                    "minWidth": "0",
                    "display": "flex",
                    "alignItems": "stretch",
                    "background": ln?.bg
                  } as CSSProperties}>
                    <div style={{
                      "flex": "none",
                      "width": "2px",
                      "background": ln?.bar
                    } as CSSProperties} />
                    <div style={{
                      "flex": "none",
                      "width": "14px",
                      "textAlign": "center",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "fontSize": "12px",
                      "lineHeight": "1.6",
                      "color": ln?.signColor,
                      "userSelect": "none"
                    } as CSSProperties}>
                      {ln?.sign}
                    </div>
                    <div style={{
                      "flex": "1",
                      "minWidth": "0",
                      "paddingRight": "10px",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "fontSize": "12px",
                      "lineHeight": "1.6",
                      "whiteSpace": "pre-wrap",
                      "overflowWrap": "anywhere",
                      "color": "var(--text-primary)"
                    } as CSSProperties}>
                      {(ln?.tokens ?? []).map((t, index4) => <Fragment key={index4}>
                        <span style={{
                          "color": t?.c
                        } as CSSProperties}>
                          {t?.s}
                        </span>
                      </Fragment>)}
                    </div>
                  </div>
                </div>
              </Fragment>)}
            </div>
          </Fragment>)}
        </div>
        <div style={{
          "flex": "none",
          "minHeight": "36px",
          "display": "flex",
          "alignItems": "center",
          "gap": "8px",
          "padding": "0 10px",
          "borderTop": "1px solid var(--border-subtle)"
        } as CSSProperties}>
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "fontSize": "11px",
            "color": "var(--text-faint)",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {values.diffOutText}
          </span>
          <button type="button" onClick={values.diffCommitClick} className={["hbs-workbenchfloat-14"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "height": "24px",
            "padding": "0 10px",
            "borderRadius": "7px",
            "display": "flex",
            "alignItems": "center",
            "cursor": "pointer",
            "fontSize": "11.5px",
            "color": "var(--accent-contrast)",
            "background": "var(--accent)",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {uiText("提交这些变更")}
          </button>
        </div>
      </>}</> : <>{Boolean(values.panelIsDiff) && <>
            <WorkbenchPanelDiffRow values={values} />
            <div data-panel-hunks="" style={{
              "flex": "1",
              "minHeight": "0",
              "overflowY": "auto"
            } as CSSProperties}>
              {(values.panelHunks ?? []).map((h, index3) => <Fragment key={index3}>
                <div className={["hbs-block"].filter(Boolean).join(' ')} style={{
                  "borderBottom": "1px solid var(--border-subtle)",
                  "opacity": h?.opacity
                } as CSSProperties}>
                  {/* 与母版的出入（2026-09-16，母版待跟）：hunk 头条从 26px / 11px 收成全页那套 28px / 11.5px。
                      每个 hunk 差 2px，一屏几个 hunk 累积起来，切形态时变更块的位置就对不上（PROMPT-W6轮）。
                      这条行的左右间距与「来自」那一段的构造还没统一：它和行号列数（停靠一列 / 全页两列）是同一个待拍板的取舍。 */}
                  <div style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "7px",
                    "height": "28px",
                    "padding": "0 10px"
                  } as CSSProperties}>
                    <span style={{
                      "flex": "none",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "fontSize": "11.5px",
                      "color": "var(--text-faint)"
                    } as CSSProperties}>
                      {h?.range}
                    </span>
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap",
                      "fontSize": "11.5px",
                      "color": "var(--text-faint)"
                    } as CSSProperties}>
                      {uiText("来自 ") + (h?.src ?? '') + (h?.session ? uiText(" · 会话「") + h.session + "」" : '')}
                    </span>
                    {Boolean(h?.actionable) && <>
                      <div className={["hbs-handle"].filter(Boolean).join(' ')} style={{
                        "flex": "none",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "2px"
                      } as CSSProperties}>
                        <button type="button" onClick={h?.accept} className={["hbs-workbenchdock-13"].filter(Boolean).join(' ')} style={{
                          "height": "20px",
                          "padding": "0 7px",
                          "borderRadius": "6px",
                          "display": "flex",
                          "alignItems": "center",
                          "fontSize": "11px",
                          "cursor": "pointer",
                          "color": "var(--accent)"
                        } as CSSProperties}>
                          {uiText("采纳")}
                        </button>
                        <button type="button" onClick={h?.discard} className={["hbs-workbenchdock-14"].filter(Boolean).join(' ')} style={{
                          "height": "20px",
                          "padding": "0 7px",
                          "borderRadius": "6px",
                          "display": "flex",
                          "alignItems": "center",
                          "fontSize": "11px",
                          "cursor": "pointer",
                          "color": "var(--text-secondary)"
                        } as CSSProperties}>
                          {uiText("丢弃")}
                        </button>
                      </div>
                    </>}
                  </div>
                  {(h?.lines ?? []).map((ln, index4) => <Fragment key={index4}>
                    <div style={{
                      "display": "flex",
                      "alignItems": "stretch",
                      "minWidth": values.codeRowMin,
                      "minHeight": "21px"
                    } as CSSProperties}>
                      <div style={{
                        "flex": "none",
                        "position": values.gutterStick,
                        "left": "0",
                        "zIndex": "2",
                        "background": values.gutterBg,
                        "width": "30px",
                        "paddingRight": "6px",
                        "textAlign": "right",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontSize": "11.5px",
                        "lineHeight": "1.65",
                        "color": "var(--text-faint)",
                        "userSelect": "none"
                      } as CSSProperties}>
                        {ln?.newNum}
                      </div>
                      <div style={{
                        "flex": "1",
                        "minWidth": "0",
                        "display": "flex",
                        "alignItems": "stretch",
                        "background": ln?.bg
                      } as CSSProperties}>
                        <div style={{
                          "flex": "none",
                          "width": "2px",
                          "background": ln?.bar
                        } as CSSProperties} />
                        <div style={{
                          "flex": "none",
                          "width": "14px",
                          "textAlign": "center",
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                          "fontSize": "12.5px",
                          "lineHeight": "1.65",
                          "color": ln?.signColor,
                          "userSelect": "none"
                        } as CSSProperties}>
                          {ln?.sign}
                        </div>
                        <div style={{
                          "flex": "1",
                          "minWidth": "0",
                          "paddingRight": "16px",
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                          "fontSize": "12.5px",
                          "lineHeight": "1.65",
                          "whiteSpace": values.codeWhite,
                          "overflowWrap": values.codeBreak,
                          "color": "var(--text-primary)"
                        } as CSSProperties}>
                          {(ln?.tokens ?? []).map((t, index5) => <Fragment key={index5}>
                            <span style={{
                              "color": t?.c
                            } as CSSProperties}>
                              {t?.s}
                            </span>
                          </Fragment>)}
                        </div>
                      </div>
                    </div>
                  </Fragment>)}
                </div>
              </Fragment>)}
            </div>
            <div style={{
              "flex": "none",
              "minHeight": "36px",
              "display": "flex",
              "alignItems": "center",
              "gap": "8px",
              "padding": "0 10px",
              "borderTop": "1px solid var(--border-subtle)"
            } as CSSProperties}>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "11px",
                "color": "var(--text-faint)",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {values.diffOutText}
              </span>
              <button type="button" onClick={values.diffCommitClick} className={["hbs-workbenchdock-15"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "24px",
                "padding": "0 10px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "11.5px",
                "color": "var(--accent-contrast)",
                "background": "var(--accent)",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {uiText("提交这些变更")}
              </button>
            </div>
          </>}</> }
