// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './GitChangesTemplate.css';
export type GitChangesTemplateValues = {
  gitSyncPanel?: React.ReactNode;
  "gitPopLeft"?: string | number;
  "chipBottom"?: string | number;
  "popMaxH"?: string | number;
  "gitBranchDdToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "gitBranchDdClose"?: () => void;
  "gitBranchDdOpen"?: boolean | string | number | boolean;
  "ctxBranchName"?: React.ReactNode;
  "branchQVal"?: string | number;
  "branchQInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "branchQPh"?: string | number;
  "gitBranchRows"?: readonly {
    "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "hasDirty"?: boolean;
    "dirty"?: React.ReactNode;
    "active"?: boolean;
  }[];
  "branchNoHit"?: boolean;
  "gitBranchNew"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "gitWtNote"?: React.ReactNode;
  "gitMsgVal"?: string | number;
  "gitMsgInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "gitRuleColor"?: string | number;
  "gitRuleNote"?: React.ReactNode;
  "gitRuleLink"?: boolean;
  "gitRuleClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "gitRuleSrc"?: string | number;
  "gitHasTotals"?: boolean;
  "gitTotalAdd"?: React.ReactNode;
  "gitTotalDel"?: React.ReactNode;
  "gitClean"?: boolean;
  "gitCleanText"?: React.ReactNode;
  "gitScopes"?: readonly {
    "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "disabled"?: boolean;
    "tooltip"?: string;
    "on"?: boolean | string | number | boolean;
    "boxBd"?: string | number;
    "boxBg"?: string | number;
    "color"?: string | number;
    "label"?: React.ReactNode;
    "add"?: React.ReactNode;
    "del"?: React.ReactNode;
  }[];
  "gitSessShow"?: boolean;
  "gitSessToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "gitSessOpen"?: boolean | string | number | boolean;
  "gitSessLabel"?: React.ReactNode;
  "gitSessRows"?: readonly {
    "name"?: React.ReactNode;
    "n"?: React.ReactNode;
    "hasLink"?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "gitActions"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "off"?: boolean | string | number;
    "cursor"?: string | number;
    "iconColor"?: string | number;
    "d"?: string | number;
    "d2"?: string | number;
    "color"?: string | number;
    "label"?: React.ReactNode;
    "kbd"?: React.ReactNode;
  }[];
  "prOn"?: boolean;
  "prTitle"?: React.ReactNode;
  "prStateBg"?: string | number;
  "prStateColor"?: string | number;
  "prState"?: React.ReactNode;
  "prOpenGh"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "prTally"?: readonly {
    "color"?: string | number;
    "d"?: string | number;
    "text"?: React.ReactNode;
  }[];
  "prFails"?: readonly {
    "text"?: React.ReactNode;
    "fix"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "prRestLabel"?: React.ReactNode;
  "prToggleRest"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "prRestOpen"?: boolean | string | number | boolean;
  "prRestRot"?: string | number;
  "prRest"?: readonly {
    "color"?: string | number;
    "d"?: string | number;
    "name"?: React.ReactNode;
    "label"?: React.ReactNode;
  }[];
  "prCycleState"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "prAddToChat"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "gitPrBy"?: React.ReactNode;
  "gitPrOn"?: boolean;
  "gitPrClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface GitChangesTemplateSlots {}
export function GitChangesTemplate({
  values,
  slots = {}
}: {
  values: GitChangesTemplateValues;
  slots?: GitChangesTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="变更与提交" className="workspace-git-popover" style={{
      "position": "fixed",
      "left": values.gitPopLeft,
      "bottom": values.chipBottom,
      "width": "min(372px, calc(100vw - 16px))",
      "maxHeight": values.popMaxH,
      "overflowY": "auto",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "12px",
      "boxShadow": "var(--shadow-pop)",
      "zIndex": "119"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "flexDirection": "column",
        "gap": "2px",
        "padding": "9px 12px 10px",
        "borderBottom": "1px solid var(--border-subtle)"
      } as CSSProperties}>
        <div style={{
          "position": "relative"
        } as CSSProperties}>
          <button type="button" onClick={values.gitBranchDdToggle} aria-expanded={values.gitBranchDdOpen as React.AriaAttributes["aria-expanded"]} className={["hbs-gitchanges-1"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "6px",
            "width": "100%",
            "height": "20px",
            "margin": "0 -4px",
            "padding": "0 4px",
            "borderRadius": "6px",
            "cursor": "pointer"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "textAlign": "left",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "12px",
              "color": "var(--text-primary)",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.ctxBranchName}
            </span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          {Boolean(values.gitBranchDdOpen) && <>
            <AnchoredPopup onDismiss={values.gitBranchDdClose} style={{
              "position": "absolute",
              "top": "25px",
              "left": "-6px",
              "width": "286px",
              "background": "var(--surface-elevated)",
              "border": "1px solid var(--border-subtle)",
              "borderRadius": "10px",
              "boxShadow": "var(--shadow-pop)",
              "padding": "4px",
              "zIndex": "6"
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
                <input value={values.branchQVal as React.ComponentProps<"input">["value"]} onChange={values.branchQInput} placeholder={values.branchQPh as React.ComponentProps<"input">["placeholder"]} aria-label={uiText("搜索分支")} style={{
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
                "maxHeight": "184px",
                "overflowY": "auto",
                "overflowX": "hidden"
              } as CSSProperties}>
                {(values.gitBranchRows ?? []).map((gbr, index0) => <Fragment key={index0}>
                  <button type="button" onClick={gbr?.pick} className={["hbs-gitchanges-2"].filter(Boolean).join(' ')} style={{
                    "display": "flex",
                    "alignItems": "flex-start",
                    "gap": "7px",
                    "width": "100%",
                    "minHeight": "27px",
                    "padding": "4px 8px",
                    "borderRadius": "6px",
                    "cursor": "pointer"
                  } as CSSProperties}>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" style={{
                      "flex": "none",
                      "marginTop": "2px"
                    } as CSSProperties}>
                      <line x1="6" y1="3" x2="6" y2="15" />
                      <circle cx="18" cy="6" r="3" />
                      <circle cx="6" cy="18" r="3" />
                      <path d="M18 9a9 9 0 0 1-9 9" />
                    </svg>
                    <div style={{
                      "flex": "1",
                      "minWidth": "0",
                      "display": "flex",
                      "flexDirection": "column",
                      "gap": "1px"
                    } as CSSProperties}>
                      <span style={{
                        "fontSize": "12px",
                        "color": "var(--text-primary)",
                        "textAlign": "left",
                        "overflow": "hidden",
                        "textOverflow": "ellipsis",
                        "whiteSpace": "nowrap",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                      } as CSSProperties}>
                        {gbr?.name}
                      </span>
                      {Boolean(gbr?.hasDirty) && <>
                        <span style={{
                          "fontSize": "10.5px",
                          "color": "var(--warning-text)",
                          "textAlign": "left"
                        } as CSSProperties}>
                          {gbr?.dirty}
                        </span>
                      </>}
                    </div>
                    {Boolean(gbr?.active) && <>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none",
                        "marginTop": "2px"
                      } as CSSProperties}>
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    </>}
                  </button>
                </Fragment>)}
                {Boolean(values.branchNoHit) && <>
                  <div style={{
                    "display": "flex",
                    "alignItems": "center",
                    "height": "42px",
                    "padding": "0 8px",
                    "fontSize": "11.5px",
                    "color": "var(--text-faint)"
                  } as CSSProperties}>
                    {uiText("没有匹配的分支")}
                  </div>
                </>}
              </div>
              <div style={{
                "height": "1px",
                "background": "var(--border-subtle)",
                "margin": "4px 0"
              } as CSSProperties} />
              <button type="button" onClick={values.gitBranchNew} className={["hbs-gitchanges-3"].filter(Boolean).join(' ')} style={{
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
                  {uiText("新建分支…")}
                </span>
              </button>
            </AnchoredPopup>
          </>}
        </div>
        <span style={{
          "fontSize": "11px",
          "lineHeight": "1.5",
          "color": "var(--text-faint)"
        } as CSSProperties}>
          {values.gitWtNote}
        </span>
      </div>
      <div style={{
        "display": "flex",
        "flexDirection": "column",
        "gap": "7px",
        "padding": "10px 12px 11px",
        "borderBottom": "1px solid var(--border-subtle)"
      } as CSSProperties}>
        <textarea value={values.gitMsgVal as React.ComponentProps<"textarea">["value"]} onChange={values.gitMsgInput} placeholder={uiText("提交信息（留空将自动生成）…")} aria-label={uiText("提交信息")} style={{
          "width": "100%",
          "minHeight": "58px",
          "resize": "vertical",
          "border": "1px solid var(--border-subtle)",
          "borderRadius": "8px",
          "background": "var(--code-bg)",
          "padding": "8px 9px",
          "fontSize": "12px",
          "lineHeight": "1.5",
          "color": "var(--text-primary)",
          "fontFamily": "inherit",
          "outline": "none"
        } as CSSProperties} />
        <div style={{
          "display": "flex",
          "alignItems": "flex-start",
          "gap": "8px"
        } as CSSProperties}>
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "fontSize": "11px",
            "lineHeight": "1.55",
            "color": values.gitRuleColor
          } as CSSProperties}>
            {values.gitRuleNote}
          </span>
          {Boolean(values.gitRuleLink) && <>
            <button type="button" onClick={values.gitRuleClick} data-hbs-tooltip={uiText("去模块库看这条规则")} className={["hbs-gitchanges-4"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "height": "17px",
              "padding": "0 6px",
              "borderRadius": "5px",
              "fontSize": "10.5px",
              "lineHeight": "17px",
              "background": "var(--accent-soft)",
              "color": "var(--accent)",
              "whiteSpace": "nowrap",
              "cursor": "pointer"
            } as CSSProperties}>
              {(values.gitRuleSrc ?? '') + " ›"}
            </button>
          </>}
        </div>
      </div>
      <div style={{
        "display": "flex",
        "flexDirection": "column",
        "padding": "9px 12px 10px",
        "borderBottom": "1px solid var(--border-subtle)"
      } as CSSProperties}>
        <div style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "8px",
          "height": "22px"
        } as CSSProperties}>
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "fontSize": "11px",
            "fontWeight": "500",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            {uiText("变更")}
          </span>
          {Boolean(values.gitHasTotals) && <>
            <span style={{
              "flex": "none",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "color": "var(--success)"
            } as CSSProperties}>
              {values.gitTotalAdd}
            </span>
            <span style={{
              "flex": "none",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "color": "var(--danger)"
            } as CSSProperties}>
              {values.gitTotalDel}
            </span>
          </>}
          {Boolean(values.gitClean) && <>
            <span style={{
              "flex": "none",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "color": "var(--text-faint)"
            } as CSSProperties}>
              {"—"}
            </span>
          </>}
        </div>
        {Boolean(values.gitClean) && <>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "minHeight": "28px",
            "fontSize": "12px",
            "color": "var(--text-faint)"
          } as CSSProperties}>
            {values.gitCleanText}
          </div>
        </>}
        {(values.gitScopes ?? []).map((gs, index1) => <Fragment key={index1}>
          <button type="button" onClick={gs?.disabled ? undefined : gs?.toggle} aria-disabled={gs?.disabled || undefined} data-hbs-tooltip={gs?.tooltip} role="checkbox" aria-checked={gs?.on as React.AriaAttributes["aria-checked"]} className={[gs?.disabled ? '' : "hbs-gitchanges-5"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "8px",
            "width": "100%",
            "minHeight": "28px",
            "padding": "0 4px",
            "margin": "0 -4px",
            "borderRadius": "6px",
            "cursor": gs?.disabled ? "default" : "pointer"
          } as CSSProperties}>
            <div style={{
              "flex": "none",
              "width": "14px",
              "height": "14px",
              "borderRadius": "4px",
              "border": "1.5px solid " + (gs?.boxBd ?? ''),
              "background": gs?.boxBg,
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center"
            } as CSSProperties}>
              {Boolean(gs?.on) && <>
                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="var(--accent-contrast)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              </>}
            </div>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "textAlign": "left",
              "fontSize": "12px",
              "color": gs?.color
            } as CSSProperties}>
              {gs?.label}
            </span>
            <span style={{
              "flex": "none",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "color": "var(--success)"
            } as CSSProperties}>
              {gs?.add}
            </span>
            <span style={{
              "flex": "none",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "color": "var(--danger)"
            } as CSSProperties}>
              {gs?.del}
            </span>
          </button>
        </Fragment>)}
        {Boolean(values.gitSessShow) && <>
          <button type="button" onClick={values.gitSessToggle} aria-expanded={values.gitSessOpen as React.AriaAttributes["aria-expanded"]} className={["hbs-gitchanges-6"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "center",
            "height": "26px",
            "marginTop": "2px",
            "padding": "0 4px",
            "marginLeft": "-4px",
            "borderRadius": "6px",
            "cursor": "pointer",
            "fontSize": "11.5px",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            {values.gitSessLabel}
          </button>
          {Boolean(values.gitSessOpen) && <>
            <div style={{
              "display": "flex",
              "flexDirection": "column",
              "padding": "1px 0 2px"
            } as CSSProperties}>
              {(values.gitSessRows ?? []).map((gr, index2) => <Fragment key={index2}>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px",
                  "minHeight": "24px",
                  "padding": "0 4px 0 14px"
                } as CSSProperties}>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "11.5px",
                    "color": "var(--text-secondary)",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {gr?.name}
                  </span>
                  <span style={{
                    "flex": "none",
                    "fontSize": "11px",
                    "color": "var(--text-faint)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {gr?.n}
                  </span>
                  {Boolean(gr?.hasLink) && <>
                    <button type="button" onClick={gr?.click} className={["hbs-gitchanges-7"].filter(Boolean).join(' ')} style={{
                      "flex": "none",
                      "height": "19px",
                      "padding": "0 5px",
                      "borderRadius": "5px",
                      "cursor": "pointer",
                      "fontSize": "11px",
                      "color": "var(--accent)"
                    } as CSSProperties}>
                      {uiText("查看 ›")}
                    </button>
                  </>}
                </div>
              </Fragment>)}
            </div>
          </>}
        </>}
      </div>
      {values.gitSyncPanel}
      <div style={{
        "display": "flex",
        "flexDirection": "column",
        "padding": "5px 5px 6px"
      } as CSSProperties}>
        {(values.gitActions ?? []).map((ga, index3) => <Fragment key={index3}>
          <button type="button" onClick={ga?.click} aria-disabled={ga?.off as React.AriaAttributes["aria-disabled"]} className={["hbs-gitchanges-8"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "8px",
            "width": "100%",
            "height": "30px",
            "padding": "0 8px",
            "borderRadius": "7px",
            "cursor": ga?.cursor
          } as CSSProperties}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={ga?.iconColor as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d={ga?.d as React.ComponentProps<"path">["d"]} />
              <path d={ga?.d2 as React.ComponentProps<"path">["d"]} />
            </svg>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "textAlign": "left",
              "fontSize": "12.5px",
              "color": ga?.color
            } as CSSProperties}>
              {ga?.label}
            </span>
            <span style={{
              "flex": "none",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "10.5px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {ga?.kbd}
            </span>
          </button>
        </Fragment>)}
      </div>
      {Boolean(values.prOn) && <>
        <div style={{
          "padding": "9px 11px 10px",
          "borderTop": "1px solid var(--border-subtle)",
          "display": "flex",
          "flexDirection": "column",
          "gap": "8px"
        } as CSSProperties}>
          <div style={{
            "display": "flex",
            "alignItems": "baseline",
            "gap": "9px"
          } as CSSProperties}>
            <span style={{
              "flex": "none",
              "fontSize": "12.5px",
              "fontWeight": "500",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {values.prTitle}
            </span>
            <span style={{
              "flex": "none",
              "fontSize": "11px",
              "padding": "1px 7px",
              "borderRadius": "9999px",
              "background": values.prStateBg,
              "color": values.prStateColor
            } as CSSProperties}>
              {values.prState}
            </span>
            <div style={{
              "flex": "1"
            } as CSSProperties} />
            <button type="button" onClick={values.prOpenGh} className={["hbs-gitchanges-9"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "fontSize": "11.5px",
              "color": "var(--accent)",
              "cursor": "pointer",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {uiText("在 GitHub 上打开 ↗")}
            </button>
          </div>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "12px"
          } as CSSProperties}>
            <span style={{
              "flex": "none",
              "fontSize": "11.5px",
              "color": "var(--text-tertiary)",
              "width": "22px"
            } as CSSProperties}>
              {"CI"}
            </span>
            {(values.prTally ?? []).map((pt, index4) => <Fragment key={index4}>
              <span style={{
                "flex": "none",
                "display": "flex",
                "alignItems": "center",
                "gap": "5px",
                "fontSize": "11.5px",
                "color": pt?.color
              } as CSSProperties}>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d={pt?.d as React.ComponentProps<"path">["d"]} />
                </svg>
                <span>
                  {pt?.text}
                </span>
              </span>
            </Fragment>)}
          </div>
          {(values.prFails ?? []).map((pf, index5) => <Fragment key={index5}>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "9px",
              "padding": "6px 9px",
              "borderRadius": "8px",
              "background": "var(--danger-soft)"
            } as CSSProperties}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" strokeWidth="2.2" strokeLinecap="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "11.5px",
                "color": "var(--text-primary)",
                "textWrap": "pretty"
              } as CSSProperties}>
                {pf?.text}
              </span>
              <button type="button" onClick={pf?.fix} className={["hbs-gitchanges-10"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "fontSize": "11.5px",
                "color": "var(--accent)",
                "cursor": "pointer",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {uiText("添加到会话")}
              </button>
            </div>
          </Fragment>)}
          {Boolean(values.prRestLabel) && <>
            <button type="button" onClick={values.prToggleRest} aria-expanded={values.prRestOpen as React.AriaAttributes["aria-expanded"]} className={["hbs-gitchanges-11"].filter(Boolean).join(' ')} style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "6px",
              "height": "20px",
              "marginLeft": "-4px",
              "padding": "0 4px",
              "borderRadius": "6px",
              "cursor": "pointer",
              "fontSize": "11.5px",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none",
                "transform": values.prRestRot,
                "transition": "transform 140ms ease"
              } as CSSProperties}>
                <path d="m9 18 6-6-6-6" />
              </svg>
              <span>
                {values.prRestLabel}
              </span>
            </button>
          </>}
          {Boolean(values.prRestOpen) && <>
            <div style={{
              "display": "flex",
              "flexDirection": "column",
              "gap": "5px",
              "paddingLeft": "2px"
            } as CSSProperties}>
              {(values.prRest ?? []).map((pr2, index6) => <Fragment key={index6}>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px"
                } as CSSProperties}>
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke={pr2?.color as React.ComponentProps<"svg">["stroke"]} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d={pr2?.d as React.ComponentProps<"path">["d"]} />
                  </svg>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "11.5px",
                    "color": "var(--text-secondary)",
                    "fontFamily": "'JetBrains Mono',Consolas,monospace",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {pr2?.name}
                  </span>
                  <span style={{
                    "flex": "none",
                    "fontSize": "11px",
                    "color": "var(--text-faint)"
                  } as CSSProperties}>
                    {pr2?.label}
                  </span>
                </div>
              </Fragment>)}
            </div>
          </>}
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "8px",
            "paddingTop": "2px"
          } as CSSProperties}>
            <button type="button" onClick={values.prCycleState} className={["hbs-gitchanges-12"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "display": "flex",
              "alignItems": "center",
              "gap": "5px",
              "height": "26px",
              "padding": "0 9px",
              "borderRadius": "7px",
              "border": "1px solid var(--border-strong)",
              "cursor": "pointer",
              "fontSize": "11.5px",
              "color": "var(--text-secondary)"
            } as CSSProperties}>
              <span>
                {uiText("状态 · ") + (values.prState ?? '')}
              </span>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d="m9 18 6-6-6-6" />
              </svg>
            </button>
            <button type="button" onClick={values.prAddToChat} className={["hbs-gitchanges-13"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "height": "26px",
              "padding": "0 9px",
              "borderRadius": "7px",
              "border": "1px solid var(--border-strong)",
              "cursor": "pointer",
              "fontSize": "11.5px",
              "color": "var(--text-secondary)"
            } as CSSProperties}>
              {uiText("添加到会话")}
            </button>
            <div style={{
              "flex": "1"
            } as CSSProperties} />
            <span style={{
              "flex": "none",
              "fontSize": "10.5px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.gitPrBy}
            </span>
          </div>
        </div>
      </>}
      {Boolean(values.gitPrOn) && <>
        <div style={{
          "padding": "5px",
          "borderTop": "1px solid var(--border-subtle)"
        } as CSSProperties}>
          <button type="button" onClick={values.gitPrClick} className={["hbs-gitchanges-14"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "8px",
            "width": "100%",
            "height": "30px",
            "padding": "0 8px",
            "borderRadius": "7px",
            "cursor": "pointer"
          } as CSSProperties}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <circle cx="18" cy="18" r="3" />
              <circle cx="6" cy="6" r="3" />
              <path d="M13 6h3a2 2 0 0 1 2 2v7" />
              <line x1="6" y1="9" x2="6" y2="21" />
            </svg>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "textAlign": "left",
              "fontSize": "12.5px",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {uiText("创建 PR")}
            </span>
            <span style={{
              "flex": "none",
              "fontSize": "10.5px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.gitPrBy}
            </span>
          </button>
        </div>
      </>}
    </div>
  </>;
}
