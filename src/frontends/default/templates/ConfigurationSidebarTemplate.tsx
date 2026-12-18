// SPDX-License-Identifier: MPL-2.0
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { usePrototypeText } from '@/i18n/usePrototypeText';
import brandInverse from '@/assets/brand/hongbaoshu-mark-inverse.png'
import brandStandard from '@/assets/brand/hongbaoshu-mark.png'
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ConfigurationSidebarTemplate.css';
export type ConfigurationSidebarTemplateValues = {
  "peekHold"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "peekRelease"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sbPos"?: string | number;
  "sbInset"?: string | number;
  "sbZ"?: string | number;
  "sbBg"?: string | number;
  "sbShadow"?: string | number;
  "knowledgeSidebarDisplay"?: string | number;
  "sidebarWidth"?: string | number;
  "sbTransition"?: string | number;
  "sbHidden"?: boolean;
  "sbPeek"?: boolean;
  "sbInnerWidth2"?: string | number;
  "showWorkspacePicker"?: boolean;
  "toggleWsMenu"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsBrandLight"?: boolean;
  "wsBrandDark"?: boolean;
  "wsShowInitial"?: boolean;
  "wsInitial"?: React.ReactNode;
  "workspace"?: React.ReactNode;
  "showNewButton"?: boolean;
  "newLabel"?: boolean | string | number | string | number;
  "newClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "showMoreButton"?: boolean;
  "closeWsMenu"?: () => void;
  "wsMenuOpen"?: boolean;
  "wsOptions"?: readonly {
    "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "meta"?: React.ReactNode;
    "active"?: boolean;
  }[];
  "wsNewClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsDetachClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "isDocs"?: boolean;
  "fileIconMode"?: unknown;
  "docCount"?: React.ReactNode;
  "docTree"?: readonly {
    "renaming"?: boolean;
    "indent"?: string | number;
    "isFolder"?: boolean;
    "rot"?: string | number;
    "isDoc"?: boolean;
    "iconColor"?: string | number;
    "renameRef"?: React.Ref<HTMLElement>;
    "renameV"?: string | number;
    "renameInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "renameKey"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "renameBlur"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "renameOff"?: boolean;
    "docAttr"?: string | number;
    "folderAttr"?: string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "weight"?: string | number;
    "color"?: string | number;
    "title"?: React.ReactNode;
    "moreLabel"?: boolean | string | number;
    "more"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "isPlan"?: boolean;
  "planList"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "weight"?: string | number;
    "title"?: React.ReactNode;
    "statusColor"?: string | number;
    "status"?: React.ReactNode;
    "progress"?: string | number;
    "barColor"?: string | number;
    "meta"?: React.ReactNode;
  }[];
  "isFiles"?: boolean;
  "pinnedFiles"?: unknown;
  "fileTree"?: unknown;
  "fileCount"?: unknown;
  "goDiff"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "isDiff"?: boolean;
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
  "isSettings"?: boolean;
  "setGroups"?: readonly {
    "label"?: React.ReactNode;
    "items"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "name"?: React.ReactNode;
      "bg"?: string | number;
      "iconColor"?: string | number;
      "p1"?: string | number;
      "p2"?: string | number;
      "color"?: string | number;
      "weight"?: string | number;
    }[];
  }[];
  "setNoCat"?: boolean;
  "isAgent"?: boolean;
  "agNav"?: readonly {
    "sep"?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "bg"?: string | number;
    "iconColor"?: string | number;
    "iconSize"?: number;
    "p1"?: string | number;
    "p2"?: string | number;
    "color"?: string | number;
    "weight"?: string | number;
  }[];
  "agNoNav"?: boolean;
};
export interface ConfigurationSidebarTemplateSlots {
  Content?: React.ReactNode;
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
  }) => React.ReactNode;
  FileTree?: (props: {
    "pinned"?: unknown;
    "nodes"?: unknown;
    "count"?: unknown;
    "iconMode"?: unknown;
    "compact"?: unknown;
  }) => React.ReactNode;
}
export function ConfigurationSidebarTemplate({
  values,
  slots = {}
}: {
  values: ConfigurationSidebarTemplateValues;
  slots?: ConfigurationSidebarTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="二级侧栏" data-surface="knowledge-sidebar" className="hbs-sidebar-motion" data-closed={values.sbHidden || undefined} inert={values.sbHidden} aria-hidden={values.sbHidden || undefined} onMouseEnter={values.peekHold} onMouseLeave={values.peekRelease} style={{
      "position": "relative",
      "display": values.knowledgeSidebarDisplay,
      "flex": "none",
      "width": values.sidebarWidth,
      "overflow": values.sbPeek ? "visible" : "hidden",
      "transition": values.sbTransition
    } as CSSProperties}>
      <div style={{
        "position": values.sbPos,
        "inset": values.sbInset,
        "zIndex": values.sbZ,
        "background": values.sbBg,
        "boxShadow": values.sbShadow,
        "width": values.sbInnerWidth2,
        "height": values.sbPeek ? "auto" : "100%",
        "borderRadius": values.sbPeek ? "var(--hbs-workspace-radius, 12px)" : undefined,
        "overflow": values.sbPeek ? "hidden" : undefined,
        "display": "flex",
        "flexDirection": "column",
        "padding": "2px 0 8px 4px"
      } as CSSProperties}>
        {Boolean(values.showWorkspacePicker) && <>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "4px",
            "padding": "4px 10px 8px 10px",
            "position": "relative"
          } as CSSProperties}>
            <button type="button" onClick={values.toggleWsMenu} className={["hbs-configurationsidebar-1"].filter(Boolean).join(' ')} style={{
              "flex": "1",
              "minWidth": "0",
              "display": "flex",
              "alignItems": "center",
              "gap": "7px",
              "height": "30px",
              "padding": "0 8px",
              "borderRadius": "8px",
              "cursor": "pointer"
            } as CSSProperties}>
              {Boolean(values.wsBrandLight) && <>
                <img src={brandStandard} alt="鸿宝书" style={{
                  "width": "18px",
                  "height": "18px",
                  "borderRadius": "5px",
                  "flex": "none",
                  "objectFit": "contain"
                } as CSSProperties} />
              </>}
              {Boolean(values.wsBrandDark) && <>
                <img src={brandInverse} alt="鸿宝书" style={{
                  "width": "18px",
                  "height": "18px",
                  "borderRadius": "5px",
                  "flex": "none",
                  "objectFit": "contain"
                } as CSSProperties} />
              </>}
              {Boolean(values.wsShowInitial) && <>
                <div style={{
                  "width": "18px",
                  "height": "18px",
                  "borderRadius": "5px",
                  "background": "var(--brand-bg)",
                  "display": "flex",
                  "alignItems": "center",
                  "justifyContent": "center",
                  "color": "#ffffff",
                  "fontSize": "10px",
                  "fontWeight": "600",
                  "flex": "none",
                  "fontFamily": "'PingFang SC','Microsoft YaHei',serif"
                } as CSSProperties}>
                  {values.wsInitial}
                </div>
              </>}
              <span style={{
                "fontSize": "13px",
                "fontWeight": "600",
                "color": "var(--text-primary)",
                "flex": "1",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {values.workspace}
              </span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="m7 15 5 5 5-5" />
                <path d="m7 9 5-5 5 5" />
              </svg>
            </button>
            {Boolean(values.showNewButton) && <>
              <button type="button" aria-label={values.newLabel as React.AriaAttributes["aria-label"]} data-hbs-tooltip={values.newLabel as React.ComponentProps<"button">["title"]} onClick={values.newClick} className={["hbs-configurationsidebar-2"].filter(Boolean).join(' ')} style={{
                "width": "28px",
                "height": "28px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "cursor": "pointer",
                "color": "var(--text-secondary)",
                "flex": "none"
              } as CSSProperties}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                  <path d="M5 12h14" />
                  <path d="M12 5v14" />
                </svg>
              </button>
            </>}
            {Boolean(values.showMoreButton) && <>
              <button type="button" aria-label={uiText("更多：新建文件夹 · 导入 · 同步")} data-hbs-tooltip={uiText("更多：新建文件夹 · 导入 · 同步")} className={["hbs-configurationsidebar-3"].filter(Boolean).join(' ')} style={{
                "width": "28px",
                "height": "28px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "cursor": "pointer",
                "color": "var(--text-tertiary)",
                "flex": "none"
              } as CSSProperties}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                  <circle cx="12" cy="12" r="1" />
                  <circle cx="19" cy="12" r="1" />
                  <circle cx="5" cy="12" r="1" />
                </svg>
              </button>
            </>}
            {Boolean(values.wsMenuOpen) && <>
              <AnchoredPopup onDismiss={values.closeWsMenu} style={{
                "position": "absolute",
                "top": "36px",
                "left": "10px",
                "right": "10px",
                "background": "var(--surface-elevated)",
                "borderRadius": "10px",
                "border": "1px solid var(--border-subtle)",
                "boxShadow": "var(--shadow-pop)",
                "padding": "5px",
                "zIndex": "80"
              } as CSSProperties}>
                {(values.wsOptions ?? []).map((w, index0) => <Fragment key={index0}>
                  <button type="button" onClick={w?.pick} className={["hbs-configurationsidebar-4"].filter(Boolean).join(' ')} style={{
                    "width": "100%",
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "8px",
                    "height": "30px",
                    "padding": "0 9px",
                    "borderRadius": "7px",
                    "cursor": "pointer",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)"
                  } as CSSProperties}>
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "textAlign": "left",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap"
                    } as CSSProperties}>
                      {w?.name}
                    </span>
                    <span style={{
                      "flex": "none",
                      "fontSize": "11px",
                      "color": "var(--text-faint)",
                      "whiteSpace": "nowrap"
                    } as CSSProperties}>
                      {w?.meta}
                    </span>
                    {Boolean(w?.active) && <>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    </>}
                  </button>
                </Fragment>)}
                <div style={{
                  "height": "1px",
                  "background": "var(--border-subtle)",
                  "margin": "5px 9px"
                } as CSSProperties} />
                <button type="button" onClick={values.wsNewClick} className={["hbs-configurationsidebar-5"].filter(Boolean).join(' ')} style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "9px",
                  "height": "30px",
                  "padding": "0 9px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "fontSize": "12.5px",
                  "color": "var(--text-primary)"
                } as CSSProperties}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" style={{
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
                    {uiText("新建工作区")}
                  </span>
                </button>
                <button type="button" onClick={values.wsDetachClick} className={["hbs-configurationsidebar-6"].filter(Boolean).join(' ')} style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "9px",
                  "height": "30px",
                  "padding": "0 9px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "fontSize": "12.5px",
                  "color": "var(--text-secondary)"
                } as CSSProperties}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d="M18 6 6 18" />
                    <path d="m6 6 12 12" />
                  </svg>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "textAlign": "left"
                  } as CSSProperties}>
                    {uiText("不绑定工作区")}
                  </span>
                </button>
              </AnchoredPopup>
            </>}
          </div>
        </>}
        {slots.Content}
        {Boolean(values.isDocs) && <>
          <div style={{
            "flex": "1",
            "overflowY": "auto",
            "padding": "0 10px 8px 10px",
            "minHeight": "0"
          } as CSSProperties}>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "6px",
              "height": "24px",
              "padding": "0 4px",
              "color": "var(--text-tertiary)",
              "fontSize": "11px",
              "fontWeight": "500"
            } as CSSProperties}>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 17v5" />
                <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
              </svg>
              <span>
                {uiText("固定")}
              </span>
            </div>
            <div className={["hbs-configurationsidebar-7"].filter(Boolean).join(' ')} style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "7px",
              "height": "28px",
              "padding": "0 8px",
              "borderRadius": "7px",
              "cursor": "pointer"
            } as CSSProperties}>
              <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                {slots.FileIcon?.({
                  "kind": "file",
                  "path": "AGENTS.md",
                  "size": "16",
                  "mode": values.fileIconMode
                })}
              </div>
              <span style={{
                "flex": "1",
                "fontSize": "12.5px",
                "color": "var(--text-secondary)",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {uiText("AGENTS.md · 工作区入口")}
              </span>
            </div>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "6px",
              "height": "24px",
              "padding": "0 4px",
              "marginTop": "10px",
              "color": "var(--text-tertiary)",
              "fontSize": "11px",
              "fontWeight": "500"
            } as CSSProperties}>
              <span>
                {uiText("文档")}
              </span>
              <span style={{
                "color": "var(--text-faint)",
                "fontWeight": "400"
              } as CSSProperties}>
                {values.docCount}
              </span>
            </div>
            {(values.docTree ?? []).map((node, index1) => <Fragment key={index1}>
              <div>
                {Boolean(node?.renaming) && <>
                  <div style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "6px",
                    "height": "28px",
                    "padding": "0 6px 0 " + (node?.indent ?? '') + "px"
                  } as CSSProperties}>
                    {Boolean(node?.isFolder) && <>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none",
                        "transform": "rotate(" + (node?.rot ?? '') + ")"
                      } as CSSProperties}>
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                    </>}
                    {Boolean(node?.isDoc) && <>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={node?.iconColor as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none"
                      } as CSSProperties}>
                        <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
                        <path d="M14 2v4a2 2 0 0 0 2 2h4" />
                      </svg>
                    </>}
                    <input ref={node?.renameRef as React.ComponentProps<"input">["ref"]} value={node?.renameV as React.ComponentProps<"input">["value"]} onChange={node?.renameInput} onKeyDown={node?.renameKey} onBlur={node?.renameBlur} aria-label={uiText("重命名")} style={{
                      "flex": "1",
                      "minWidth": "0",
                      "height": "24px",
                      "padding": "0 6px",
                      "borderRadius": "6px",
                      "border": "1px solid var(--border-strong)",
                      "background": "var(--surface-elevated)",
                      "outline": "none",
                      "fontSize": "12.5px",
                      "color": "var(--text-primary)",
                      "fontFamily": "inherit"
                    } as CSSProperties} />
                  </div>
                </>}
                {Boolean(node?.renameOff) && <>
                  <div role="button" tabIndex={0} data-doc-id={node?.docAttr} data-doc-folder={node?.folderAttr} onClick={node?.click} className={["hbs-block", "hbs-configurationsidebar-8"].filter(Boolean).join(' ')} style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "6px",
                    "height": "28px",
                    "padding": "0 6px 0 " + (node?.indent ?? '') + "px",
                    "borderRadius": "7px",
                    "cursor": "pointer",
                    "background": node?.bg
                  } as CSSProperties}>
                    {Boolean(node?.isFolder) && <>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none",
                        "transform": "rotate(" + (node?.rot ?? '') + ")",
                        "transition": "transform 150ms ease"
                      } as CSSProperties}>
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                    </>}
                    {Boolean(node?.isDoc) && <>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={node?.iconColor as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none"
                      } as CSSProperties}>
                        <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
                        <path d="M14 2v4a2 2 0 0 0 2 2h4" />
                      </svg>
                    </>}
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap",
                      "fontSize": "12.5px",
                      "fontWeight": node?.weight,
                      "color": node?.color
                    } as CSSProperties}>
                      {node?.title}
                    </span>
                    <button type="button" aria-label={node?.moreLabel as React.AriaAttributes["aria-label"]} onClick={node?.more} className={["hbs-handle", "hbs-configurationsidebar-9"].filter(Boolean).join(' ')} style={{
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
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                        <circle cx="12" cy="12" r="1" />
                        <circle cx="19" cy="12" r="1" />
                        <circle cx="5" cy="12" r="1" />
                      </svg>
                    </button>
                  </div>
                </>}
              </div>
            </Fragment>)}
          </div>
        </>}
        {Boolean(values.isPlan) && <>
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
              "padding": "0 0 6px 0",
              "fontSize": "12px"
            } as CSSProperties}>
              <div style={{
                "padding": "3px 9px",
                "borderRadius": "6px",
                "background": "var(--selected)",
                "color": "var(--text-primary)",
                "fontWeight": "500",
                "cursor": "pointer"
              } as CSSProperties}>
                {uiText("活跃")}
              </div>
              <div className={["hbs-configurationsidebar-10"].filter(Boolean).join(' ')} style={{
                "padding": "3px 9px",
                "borderRadius": "6px",
                "color": "var(--text-tertiary)",
                "cursor": "pointer"
              } as CSSProperties}>
                {uiText("最近完成")}
              </div>
              <div className={["hbs-configurationsidebar-11"].filter(Boolean).join(' ')} style={{
                "padding": "3px 9px",
                "borderRadius": "6px",
                "color": "var(--text-tertiary)",
                "cursor": "pointer"
              } as CSSProperties}>
                {uiText("归档")}
              </div>
              <div style={{
                "flex": "1"
              } as CSSProperties} />
              <div title={uiText("筛选与排序")} className={["hbs-configurationsidebar-12"].filter(Boolean).join(' ')} style={{
                "width": "24px",
                "height": "24px",
                "borderRadius": "6px",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "cursor": "pointer",
                "color": "var(--text-tertiary)"
              } as CSSProperties}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 6h18" />
                  <path d="M7 12h10" />
                  <path d="M10 18h4" />
                </svg>
              </div>
            </div>
            {(values.planList ?? []).map((p, index2) => <Fragment key={index2}>
              <button type="button" onClick={p?.click} className={["hbs-configurationsidebar-13"].filter(Boolean).join(' ')} style={{
                "width": "100%",
                "display": "flex",
                "flexDirection": "column",
                "gap": "3px",
                "padding": "7px 8px",
                "borderRadius": "8px",
                "cursor": "pointer",
                "textAlign": "left",
                "background": p?.bg,
                "marginBottom": "1px"
              } as CSSProperties}>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "7px"
                } as CSSProperties}>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap",
                    "fontSize": "12.5px",
                    "fontWeight": p?.weight,
                    "color": "var(--text-primary)"
                  } as CSSProperties}>
                    {p?.title}
                  </span>
                  <span style={{
                    "fontSize": "11px",
                    "color": p?.statusColor,
                    "flex": "none"
                  } as CSSProperties}>
                    {p?.status}
                  </span>
                </div>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px"
                } as CSSProperties}>
                  <div style={{
                    "flex": "1",
                    "height": "3px",
                    "borderRadius": "2px",
                    "background": "var(--surface-2)",
                    "overflow": "hidden"
                  } as CSSProperties}>
                    <div style={{
                      "height": "100%",
                      "width": p?.progress,
                      "borderRadius": "2px",
                      "background": p?.barColor
                    } as CSSProperties} />
                  </div>
                  <span style={{
                    "fontSize": "10.5px",
                    "color": "var(--text-faint)",
                    "flex": "none"
                  } as CSSProperties}>
                    {p?.meta}
                  </span>
                </div>
              </button>
            </Fragment>)}
          </div>
        </>}
        {Boolean(values.isFiles) && <>
          <div style={{
            "flex": "1",
            "overflowY": "auto",
            "minHeight": "0"
          } as CSSProperties}>
            <div className="sc-host" data-sc-name="鸿宝书 文件树">
              {slots.FileTree?.({
                "pinned": values.pinnedFiles,
                "nodes": values.fileTree,
                "count": values.fileCount,
                "iconMode": values.fileIconMode,
                "compact": false
              })}
            </div>
          </div>
          <button type="button" onClick={values.goDiff} data-hbs-tooltip={uiText("打开 Diff 工作区")} className={["hbs-configurationsidebar-14"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "height": "34px",
            "display": "flex",
            "alignItems": "center",
            "gap": "7px",
            "padding": "0 12px",
            "marginRight": "4px",
            "borderTop": "1px solid var(--border-subtle)",
            "cursor": "pointer",
            "color": "var(--text-secondary)",
            "fontSize": "12px"
          } as CSSProperties}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            <span>
              {"变更 19 处"}
            </span>
            <div style={{
              "flex": "1"
            } as CSSProperties} />
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
        </>}
        {Boolean(values.isDiff) && <>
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
              {(values.diffScopes ?? []).map((sc, index3) => <Fragment key={index3}>
                <button type="button" onClick={sc?.click} className={["hbs-configurationsidebar-15"].filter(Boolean).join(' ')} style={{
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
            {(values.diffGroups ?? []).map((g, index4) => <Fragment key={index4}>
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
                {(g?.items ?? []).map((f, index5) => <Fragment key={index5}>
                  <div role="button" tabIndex={0} onClick={f?.click} title={f?.path as React.ComponentProps<"div">["title"]} className={["hbs-block", "hbs-configurationsidebar-16"].filter(Boolean).join(' ')} style={{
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
                    <button type="button" aria-label={uiText("更多操作")} title={uiText("更多操作")} onClick={f?.more} className={["hbs-handle", "hbs-configurationsidebar-17"].filter(Boolean).join(' ')} style={{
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
                  <button type="button" onClick={g?.showMore} className={["hbs-configurationsidebar-18"].filter(Boolean).join(' ')} style={{
                    "width": "100%",
                    "display": "flex",
                    "alignItems": "center",
                    "height": "26px",
                    "padding": "0 8px",
                    "borderRadius": "7px",
                    "cursor": "pointer",
                    "fontSize": "11.5px",
                    "color": "var(--text-tertiary)",
                    "textAlign": "left"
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
            <button type="button" onClick={values.acceptAll} className={["hbs-configurationsidebar-19"].filter(Boolean).join(' ')} style={{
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
            <button type="button" onClick={values.discardAll} className={["hbs-configurationsidebar-20"].filter(Boolean).join(' ')} style={{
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
            <button type="button" onClick={values.commitChanges} className={["hbs-configurationsidebar-21"].filter(Boolean).join(' ')} style={{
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
        </>}
        {Boolean(values.isSettings) && <>
          <div style={{
            "flex": "1",
            "overflowY": "auto",
            "padding": "0 10px 8px 10px",
            "minHeight": "0"
          } as CSSProperties}>
            {(values.setGroups ?? []).map((g, index6) => <Fragment key={index6}>
              <div>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "height": "24px",
                  "padding": "0 4px",
                  "marginTop": "8px",
                  "color": "var(--text-tertiary)",
                  "fontSize": "11px",
                  "fontWeight": "500"
                } as CSSProperties}>
                  {g?.label}
                </div>
                {(g?.items ?? []).map((c, index7) => <Fragment key={index7}>
                  <button type="button" onClick={c?.click} title={c?.name as React.ComponentProps<"button">["title"]} className={["hbs-configurationsidebar-22"].filter(Boolean).join(' ')} style={{
                    "width": "100%",
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "8px",
                    "height": "30px",
                    "padding": "0 8px",
                    "borderRadius": "7px",
                    "cursor": "pointer",
                    "textAlign": "left",
                    "background": c?.bg
                  } as CSSProperties}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={c?.iconColor as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                      "flex": "none"
                    } as CSSProperties}>
                      <path d={c?.p1 as React.ComponentProps<"path">["d"]} />
                      <path d={c?.p2 as React.ComponentProps<"path">["d"]} />
                    </svg>
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap",
                      "fontSize": "12.5px",
                      "color": c?.color,
                      "fontWeight": c?.weight
                    } as CSSProperties}>
                      {c?.name}
                    </span>
                  </button>
                </Fragment>)}
              </div>
            </Fragment>)}
            {Boolean(values.setNoCat) && <>
              <div style={{
                "padding": "18px 8px",
                "fontSize": "11.5px",
                "color": "var(--text-faint)"
              } as CSSProperties}>
                {uiText("没有匹配的分类")}
              </div>
            </>}
          </div>
        </>}
        {Boolean(values.isAgent) && <>
          <div style={{
            "flex": "1",
            "overflowY": "auto",
            "padding": "2px 10px 8px 10px",
            "minHeight": "0"
          } as CSSProperties}>
            {(values.agNav ?? []).map((n, index8) => <Fragment key={index8}>
              <div>
                {Boolean(n?.sep) && <>
                  <div style={{
                    "height": "1px",
                    "background": "var(--border-subtle)",
                    "margin": "6px 8px"
                  } as CSSProperties} />
                </>}
                <button type="button" onClick={n?.click} title={n?.name as React.ComponentProps<"button">["title"]} className={["hbs-configurationsidebar-23"].filter(Boolean).join(' ')} style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px",
                  "height": "30px",
                  "padding": "0 8px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "textAlign": "left",
                  "background": n?.bg
                } as CSSProperties}>
                  <span style={{
                    "width": "20px",
                    "display": "inline-flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "flex": "none"
                  } as CSSProperties}>
                    <svg width={n?.iconSize ?? 18} height={n?.iconSize ?? 18} viewBox="0 0 24 24" fill="none" stroke={n?.iconColor as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                      "flex": "none"
                    } as CSSProperties}>
                      <path d={n?.p1 as React.ComponentProps<"path">["d"]} />
                      <path d={n?.p2 as React.ComponentProps<"path">["d"]} />
                    </svg>
                  </span>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap",
                    "fontSize": "12.5px",
                    "color": n?.color,
                    "fontWeight": n?.weight
                  } as CSSProperties}>
                    {n?.name}
                  </span>
                </button>
              </div>
            </Fragment>)}
            {Boolean(values.agNoNav) && <>
              <div style={{
                "padding": "18px 8px",
                "fontSize": "11.5px",
                "color": "var(--text-faint)"
              } as CSSProperties}>
                {uiText("没有匹配的配置项")}
              </div>
            </>}
          </div>
        </>}
      </div>
    </div>
  </>;
}
