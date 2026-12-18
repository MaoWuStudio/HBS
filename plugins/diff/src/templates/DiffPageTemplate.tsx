// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '../environment';
import brandInverse from '../assets/hongbaoshu-mark-inverse.png'
import brandStandard from '../assets/hongbaoshu-mark.png'
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './DiffPageTemplate.css';
export type DiffPageTemplateValues = {
  "diffShowWork"?: boolean;
  "diffBarIdle"?: boolean;
  "diffCrumbs"?: readonly {
    "flexRule"?: string | number;
    "minW"?: string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "full"?: string | number;
    "color"?: string | number;
    "weight"?: string | number;
    "cursor"?: string | number;
    "name"?: React.ReactNode;
    "sep"?: boolean;
  }[];
  "showSplitToggle"?: boolean;
  "splitAria"?: boolean | string | number;
  "splitTabi"?: string | number;
  "pickSplit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "splitTitle"?: string | number;
  "splitCursor"?: string | number;
  "splitColor"?: string | number;
  "splitWeight"?: string | number;
  "splitBg"?: string | number;
  "pickInline"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "inlineColor"?: string | number;
  "inlineWeight"?: string | number;
  "inlineBg"?: string | number;
  "prevHunk"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "hunkPos"?: React.ReactNode;
  "nextHunk"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "discardFile"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "acceptFile"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "showDiffMore"?: boolean;
  "moreDiffActions"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "diffMetaIndent"?: string | number;
  "diffMetaText"?: React.ReactNode;
  "openSourceSession"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "diffSourceSession"?: string | number;
  "hunks"?: readonly {
    "id"?: string | number;
    "opacity"?: string | number;
    "accepted"?: boolean;
    "range"?: React.ReactNode;
    "jump"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "src"?: React.ReactNode;
    "session"?: string | number;
    "discarded"?: boolean;
    "undo"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "actionable"?: boolean;
    "accept"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "discard"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "isInline"?: boolean;
    "lines"?: readonly {
      "oldNum"?: React.ReactNode;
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
    "isSplit"?: boolean;
    "rows"?: readonly {
      "lNum"?: React.ReactNode;
      "lBg"?: string | number;
      "lBar"?: string | number;
      "lSign"?: React.ReactNode;
      "lTokens"?: readonly {
        "c"?: string | number;
        "s"?: React.ReactNode;
      }[];
      "rNum"?: React.ReactNode;
      "rBg"?: string | number;
      "rBar"?: string | number;
      "rSign"?: React.ReactNode;
      "rTokens"?: readonly {
        "c"?: string | number;
        "s"?: React.ReactNode;
      }[];
    }[];
    "hasGap"?: boolean;
    "expandGap"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "gapText"?: React.ReactNode;
  }[];
  /* 与母版的出入（2026-09-16，母版待跟）：代码 / 变更正文行的几何与折行交给这一组值。
     母版在停靠面板和两张全页里各写了一套字号行距（11/12/1.6 对 11.5/12.5/1.65），同一个文件在两态下
     每行差 1.5px；行号槽还一边是 34+8、一边是 40 + 一个失效的四值简写。现在统一成一套，并补上
     「自动换行」开关：关掉时整行按 max-content 撑开走横向滚动，行号槽 sticky 钉在左边（PROMPT-W6轮）。 */
  "codeRowMin"?: string | number;
  "codeWhite"?: CSSProperties["whiteSpace"];
  "codeBreak"?: CSSProperties["overflowWrap"];
  "gutterStick"?: CSSProperties["position"];
  "gutterBg"?: string | number;
  "diffNumW"?: string | number;
  "diffAllDone"?: boolean;
  "brandLight"?: boolean;
  "brandDark"?: boolean;
  "diffFileCount"?: string | number;
  "commitChanges"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "diffNone"?: boolean;
};
export interface DiffPageTemplateSlots {}
export function DiffPageTemplate({
  values,
  slots = {}
}: {
  values: DiffPageTemplateValues;
  slots?: DiffPageTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    {/* 与母版的出入（2026-09-16，母版待跟）：这张全页不再自带顶栏。母版里 Diff 全页与停靠面板各有一条变更行（控件集合、
        守卫、按钮形态全不同），现在两边共用 `WorkbenchPanelDiffRow`，由宿主挂在正文之上（PROMPT-W5轮）。
        只给那条顶栏用的值（面包屑 / 各颗钮）还留在本文件的值类型里：母版那边这条行还在，删了下一次重抄对不上。 */}
    {Boolean(values.diffShowWork) && <>
      <div data-diff-scroll="1" style={{
        "flex": "1",
        "minHeight": "0",
        "overflowY": "auto",
        "background": "var(--surface-1)"
      } as CSSProperties}>
        {/* 与母版的出入（2026-09-16，母版待跟）：「Diff 元信息条」删掉。停靠面板的正文没这一条，
            放大态多出的 30px 让第一个变更块在两态之间跳；路径已在行里的「切换文件」上，
            里面那个「查看本会话相关修改」入口挪进了「更多」菜单（PROMPT-W5轮）。 */}
        {(values.hunks ?? []).map((h, index1) => <Fragment key={index1}>
          <div data-hunk={h?.id} className={["hbs-block"].filter(Boolean).join(' ')} style={{
            "borderBottom": "1px solid var(--border-subtle)",
            "opacity": h?.opacity
          } as CSSProperties}>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "8px",
              "height": "28px",
              "padding": "0 12px"
            } as CSSProperties}>
              {Boolean(h?.accepted) && <>
                <span title={uiText("已采纳")} style={{
                  "flex": "none",
                  "width": "6px",
                  "height": "6px",
                  "borderRadius": "50%",
                  "background": "var(--success)"
                } as CSSProperties} />
              </>}
              <span style={{
                "flex": "none",
                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                "fontSize": "11.5px",
                "color": "var(--text-faint)"
              } as CSSProperties}>
                {h?.range}
              </span>
              <button type="button" onClick={h?.session ? h?.jump : undefined} disabled={!h?.session} title={h?.session ? uiText("查看本会话相关修改") : undefined} className={["hbs-diffpage-8"].filter(Boolean).join(' ')} style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "4px",
                "minWidth": "0",
                "overflow": "hidden",
                "cursor": h?.session ? "pointer" : "default",
                "fontSize": "11.5px",
                "color": "var(--text-tertiary)",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                <span style={{
                  "flex": "none"
                } as CSSProperties}>
                  {uiText("来自")}
                </span>
                <span style={{
                  "flex": "none",
                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                  "color": "var(--text-secondary)"
                } as CSSProperties}>
                  {h?.src}
                </span>
                {Boolean(h?.session) && <span style={{
                  "flex": "none",
                  "color": "var(--text-faint)"
                } as CSSProperties}>
                  {"·"}
                </span>}
                {Boolean(h?.session) && <span style={{
                  "minWidth": "0",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis"
                } as CSSProperties}>
                  {uiText("会话「") + (h?.session ?? '') + "」"}
                </span>}
              </button>
              <div style={{
                "flex": "1",
                "minWidth": "6px"
              } as CSSProperties} />
              {Boolean(h?.discarded) && <>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "9px",
                  "flex": "none"
                } as CSSProperties}>
                  <span style={{
                    "fontSize": "11.5px",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    {uiText("已丢弃")}
                  </span>
                  <button type="button" onClick={h?.undo} style={{
                    "display": "inline-block",
                    "fontSize": "11.5px",
                    "color": "var(--accent)",
                    "cursor": "pointer"
                  } as CSSProperties}>
                    {uiText("撤销")}
                  </button>
                </div>
              </>}
              {Boolean(h?.actionable) && <>
                <div className={["hbs-handle"].filter(Boolean).join(' ')} style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "2px",
                  "flex": "none"
                } as CSSProperties}>
                  <button type="button" onClick={h?.accept} className={["hbs-diffpage-9"].filter(Boolean).join(' ')} style={{
                    "height": "22px",
                    "padding": "0 8px",
                    "borderRadius": "6px",
                    "display": "flex",
                    "alignItems": "center",
                    "fontSize": "11.5px",
                    "cursor": "pointer",
                    "color": "var(--accent)"
                  } as CSSProperties}>
                    {uiText("采纳")}
                  </button>
                  <button type="button" onClick={h?.discard} className={["hbs-diffpage-10"].filter(Boolean).join(' ')} style={{
                    "height": "22px",
                    "padding": "0 8px",
                    "borderRadius": "6px",
                    "display": "flex",
                    "alignItems": "center",
                    "fontSize": "11.5px",
                    "cursor": "pointer",
                    "color": "var(--text-secondary)"
                  } as CSSProperties}>
                    {uiText("丢弃")}
                  </button>
                </div>
              </>}
            </div>
            {Boolean(h?.isInline) && <>
              {(h?.lines ?? []).map((ln, index2) => <Fragment key={index2}>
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
                    "width": values.diffNumW,
                    "paddingRight": "6px",
                    "textAlign": "right",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "11.5px",
                    "lineHeight": "1.65",
                    "color": "var(--text-faint)",
                    "userSelect": "none"
                  } as CSSProperties}>
                    {ln?.oldNum}
                  </div>
                  <div style={{
                    "flex": "none",
                    "position": values.gutterStick,
                    "left": values.diffNumW,
                    "zIndex": "2",
                    "background": values.gutterBg,
                    "width": values.diffNumW,
                    "paddingRight": "8px",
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
                    "borderRadius": "0",
                    "background": ln?.bg
                  } as CSSProperties}>
                    <div style={{
                      "flex": "none",
                      "width": "2px",
                      "background": ln?.bar
                    } as CSSProperties} />
                    <div style={{
                      "flex": "none",
                      "width": "16px",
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
                      {(ln?.tokens ?? []).map((t, index3) => <Fragment key={index3}>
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
            </>}
            {Boolean(h?.isSplit) && <>
              {(h?.rows ?? []).map((r, index4) => <Fragment key={index4}>
                <div style={{
                  "display": "flex",
                  "alignItems": "stretch",
                  "minHeight": "21px"
                } as CSSProperties}>
                  <div style={{
                    "flex": "1 1 50%",
                    "minWidth": "0",
                    "display": "flex",
                    "alignItems": "stretch",
                    "borderRight": "1px solid var(--border-subtle)"
                  } as CSSProperties}>
                    <div style={{
                      "flex": "none",
                      "width": values.diffNumW,
                      "paddingRight": "8px",
                      "textAlign": "right",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "fontSize": "11.5px",
                      "lineHeight": "1.65",
                      "color": "var(--text-faint)",
                      "userSelect": "none"
                    } as CSSProperties}>
                      {r?.lNum}
                    </div>
                    <div style={{
                      "flex": "1",
                      "minWidth": "0",
                      "display": "flex",
                      "alignItems": "stretch",
                      "borderRadius": "0",
                      "background": r?.lBg
                    } as CSSProperties}>
                      <div style={{
                        "flex": "none",
                        "width": "2px",
                        "background": r?.lBar
                      } as CSSProperties} />
                      <div style={{
                        "flex": "none",
                        "width": "14px",
                        "textAlign": "center",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontSize": "12.5px",
                        "lineHeight": "1.65",
                        "color": "var(--danger)",
                        "userSelect": "none"
                      } as CSSProperties}>
                        {r?.lSign}
                      </div>
                      <div style={{
                        "flex": "1",
                        "minWidth": "0",
                        "paddingRight": "10px",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontSize": "12.5px",
                        "lineHeight": "1.65",
                        "whiteSpace": "pre-wrap",
                        "overflowWrap": "anywhere",
                        "color": "var(--text-primary)"
                      } as CSSProperties}>
                        {(r?.lTokens ?? []).map((t, index5) => <Fragment key={index5}>
                          <span style={{
                            "color": t?.c
                          } as CSSProperties}>
                            {t?.s}
                          </span>
                        </Fragment>)}
                      </div>
                    </div>
                  </div>
                  <div style={{
                    "flex": "1 1 50%",
                    "minWidth": "0",
                    "display": "flex",
                    "alignItems": "stretch"
                  } as CSSProperties}>
                    <div style={{
                      "flex": "none",
                      "width": values.diffNumW,
                      "paddingRight": "8px",
                      "textAlign": "right",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "fontSize": "11.5px",
                      "lineHeight": "1.65",
                      "color": "var(--text-faint)",
                      "userSelect": "none"
                    } as CSSProperties}>
                      {r?.rNum}
                    </div>
                    <div style={{
                      "flex": "1",
                      "minWidth": "0",
                      "display": "flex",
                      "alignItems": "stretch",
                      "borderRadius": "0",
                      "background": r?.rBg
                    } as CSSProperties}>
                      <div style={{
                        "flex": "none",
                        "width": "2px",
                        "background": r?.rBar
                      } as CSSProperties} />
                      <div style={{
                        "flex": "none",
                        "width": "14px",
                        "textAlign": "center",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontSize": "12.5px",
                        "lineHeight": "1.65",
                        "color": "var(--success)",
                        "userSelect": "none"
                      } as CSSProperties}>
                        {r?.rSign}
                      </div>
                      <div style={{
                        "flex": "1",
                        "minWidth": "0",
                        "paddingRight": "10px",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontSize": "12.5px",
                        "lineHeight": "1.65",
                        "whiteSpace": "pre-wrap",
                        "overflowWrap": "anywhere",
                        "color": "var(--text-primary)"
                      } as CSSProperties}>
                        {(r?.rTokens ?? []).map((t, index6) => <Fragment key={index6}>
                          <span style={{
                            "color": t?.c
                          } as CSSProperties}>
                            {t?.s}
                          </span>
                        </Fragment>)}
                      </div>
                    </div>
                  </div>
                </div>
              </Fragment>)}
            </>}
            {Boolean(h?.hasGap) && <>
              <button type="button" onClick={h?.expandGap} className={["hbs-diffpage-11"].filter(Boolean).join(' ')} style={{
                "display": "flex",
                "alignItems": "center",
                "width": "100%",
                "height": "24px",
                "paddingLeft": values.diffMetaIndent,
                "paddingRight": "16px",
                "textAlign": "left",
                "fontSize": "11.5px",
                "color": "var(--text-faint)",
                "cursor": "pointer"
              } as CSSProperties}>
                {h?.gapText}
              </button>
            </>}
          </div>
        </Fragment>)}
        <div style={{
          "height": "48px"
        } as CSSProperties} />
      </div>
    </>}
    {Boolean(values.diffAllDone) && <>
      <div data-screen-label="Diff 全部处理完" style={{
        "flex": "1",
        "display": "flex",
        "flexDirection": "column",
        "alignItems": "center",
        "justifyContent": "center",
        "gap": "13px",
        "padding": "40px 24px"
      } as CSSProperties}>
        {Boolean(values.brandLight) && <>
          <img src={brandStandard} alt="鸿宝书" style={{
            "width": "40px",
            "height": "40px",
            "borderRadius": "11px",
            "boxShadow": "0 4px 12px var(--accent-glow)",
            "objectFit": "contain",
            "flex": "none"
          } as CSSProperties} />
        </>}
        {Boolean(values.brandDark) && <>
          <img src={brandInverse} alt="鸿宝书" style={{
            "width": "40px",
            "height": "40px",
            "borderRadius": "11px",
            "boxShadow": "0 4px 12px var(--accent-glow)",
            "objectFit": "contain",
            "flex": "none"
          } as CSSProperties} />
        </>}
        <div style={{
          "fontSize": "15px",
          "color": "var(--text-primary)"
        } as CSSProperties}>
          {(values.diffFileCount ?? '') + uiText(" 个变更已全部处理")}
        </div>
        <div style={{
          "fontSize": "12.5px",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          {uiText("可以提交了")}
        </div>
        <button type="button" onClick={values.commitChanges} className={["hbs-diffpage-12"].filter(Boolean).join(' ')} style={{
          "marginTop": "4px",
          "height": "30px",
          "padding": "0 16px",
          "borderRadius": "8px",
          "display": "flex",
          "alignItems": "center",
          "cursor": "pointer",
          "fontSize": "12.5px",
          "fontWeight": "500",
          "background": "var(--accent)",
          "color": "var(--accent-contrast)"
        } as CSSProperties}>
          {uiText("提交…")}
        </button>
      </div>
    </>}
    {Boolean(values.diffNone) && <>
      <div data-screen-label="Diff 空态" style={{
        "flex": "1",
        "display": "flex",
        "flexDirection": "column",
        "alignItems": "center",
        "justifyContent": "center",
        "gap": "13px",
        "padding": "40px 24px"
      } as CSSProperties}>
        {Boolean(values.brandLight) && <>
          <img src={brandStandard} alt="鸿宝书" style={{
            "width": "40px",
            "height": "40px",
            "borderRadius": "11px",
            "boxShadow": "0 4px 12px var(--accent-glow)",
            "objectFit": "contain",
            "flex": "none"
          } as CSSProperties} />
        </>}
        {Boolean(values.brandDark) && <>
          <img src={brandInverse} alt="鸿宝书" style={{
            "width": "40px",
            "height": "40px",
            "borderRadius": "11px",
            "boxShadow": "0 4px 12px var(--accent-glow)",
            "objectFit": "contain",
            "flex": "none"
          } as CSSProperties} />
        </>}
        <div style={{
          "fontSize": "15px",
          "color": "var(--text-primary)"
        } as CSSProperties}>
          {uiText("没有待审阅的变更")}
        </div>
        <div style={{
          "fontSize": "12.5px",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          {uiText("AI 修改文件后，变更会出现在这里")}
        </div>
      </div>
    </>}
  </>;
}
