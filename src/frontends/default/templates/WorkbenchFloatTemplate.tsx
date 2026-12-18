// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText';
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import { BrowserPageTabIcon } from '../workbench/BrowserPageTabIcon'
import { useWorkbenchTabScroll } from '../workbench/useWorkbenchTabScroll'
import './WorkbenchFloatTemplate.css';
import { WorkbenchFilesContent } from './WorkbenchDockTemplate';
export type WorkbenchFloatTemplateValues = {
  "floatXPx"?: string | number;
  "floatYPx"?: string | number;
  "floatWPx"?: string | number;
  "floatHPx"?: string | number;
  "floatDragStart"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "panelTabs"?: readonly {
    key?: string;
    activeFlag?: string | number;
    aiCursor?: boolean;
    faviconUrl?: string;
    headless?: boolean;
    closeLabel?: string;
    close?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "title"?: string | number;
    "bg"?: string | number;
    "color"?: string | number;
    "p1"?: string | number;
    "p2"?: string | number;
    "aiDot"?: boolean;
    "weight"?: string | number;
    "name"?: React.ReactNode;
    "hasBadge"?: boolean;
    "badge"?: React.ReactNode;
  }[];
  "tipNewSurf"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "newTabLabel"?: string;
  "onNewTabClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "zoomTab"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "floatMinimize"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "toDock"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "closePanel"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "panelNoTabs"?: boolean;
  "launcherItems"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "p1"?: string | number;
    "p2"?: string | number;
    "name"?: React.ReactNode;
    "key"?: React.ReactNode;
  }[];
  "panelIsSession"?: boolean;
  /** 侧边会话跟随的主会话标题；没有时这一行只写「侧边会话」。 */
  panelSessParentTitle?: React.ReactNode;
  "openSideInMain"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "openSentCap"?: unknown;
  "capTipEnter"?: unknown;
  "capTipLeave"?: unknown;
  "fileIconMode"?: unknown;
  "view"?: unknown;
  "panelBind"?: unknown;
  "panelSessTitle"?: unknown;
  "panelSelection"?: unknown;
  "toastFn"?: unknown;
  "crossToMain"?: unknown;
  "composerKit"?: unknown;
  "panelIsDiff"?: boolean;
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
  "panelIsFiles"?: boolean;
  "pfTreeOn"?: boolean | string | number | boolean;
  "tipFileTree"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "pfTreeToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "pfTreeColor"?: string | number;
  "pfTreeBg"?: string | number;
  "crumbPath"?: unknown;
  "panelCrumb"?: React.ReactNode;
  "isMarkdownFile"?: boolean;
  "mdToggleLabel"?: boolean | string | number;
  "mdToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "isMdRender"?: boolean;
  "mdBtnShowCode"?: boolean;
  "mdIsSource"?: boolean;
  "pfWrapToggleOn"?: boolean;
  "codeWrapOn"?: boolean;
  "toggleFileWrap"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "pfHasDiff"?: boolean;
  "pfDiffLabel"?: boolean | string | number;
  "pfDiffOn"?: boolean | string | number;
  "pfDiffToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "pfDiffColor"?: string | number;
  "pfDiffWeight"?: string | number;
  "pfDiffBg"?: string | number;
  "pfWide"?: boolean;
  "pfAdd"?: React.ReactNode;
  "pfDel"?: React.ReactNode;
  "fileAnnoCtaOn"?: boolean;
  "fileAnnoCtaLabel"?: boolean | string | number;
  "fileAnnoSend"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "fileAnnoCtaText"?: React.ReactNode;
  "quickOpen"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "fileCtxOn"?: boolean;
  "tipFileCtx"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "addFileToCtx"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "fileCopyOn"?: boolean;
  "tipFileCopy"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "copyFileContent"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipFileMore"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "moreFileActions"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "pfTreeFlex"?: string | number;
  "pfTreeW"?: string | number;
  "pfTreeBd"?: string | number;
  "pinnedFiles"?: unknown;
  "fileTree"?: unknown;
  "fileCount"?: unknown;
  "pfBodyOn"?: boolean;
  "pfDiff"?: boolean;
  "pfDiffMeta"?: React.ReactNode;
  "pfDiffLines"?: readonly {
    "bg"?: string | number;
    "num"?: React.ReactNode;
    "c"?: string | number;
    "sign"?: React.ReactNode;
    "text"?: React.ReactNode;
  }[];
  "pfPreviewDisplay"?: string | number;
  "isCodeState"?: boolean;
  "codeLines"?: readonly {
    "num"?: React.ReactNode;
    "fold"?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "text"?: React.ReactNode;
    "code"?: boolean;
    "numColor"?: string | number;
    "bg"?: string | number;
    "bar"?: string | number;
    "tokens"?: readonly {
      "c"?: string | number;
      "s"?: React.ReactNode;
    }[];
    "bubble"?: boolean;
    "annoBadge"?: boolean;
    "annoOpen"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "annoTip"?: boolean | string | number;
    "annoNo"?: React.ReactNode;
    "annoComposeOn"?: boolean;
    "annoThreadOn"?: boolean;
  }[];
  "selCountLabel"?: string | number;
  "addSelToCtx"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "selBtnText"?: React.ReactNode;
  "codeAnnoOpen"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "annoBtnText"?: React.ReactNode;
  "fAnnoQuote"?: unknown;
  "fAnnoValue"?: unknown;
  "fAnnoInput"?: unknown;
  "fAnnoOk"?: unknown;
  "fAnnoCancelFn"?: unknown;
  "fThreadAnno"?: unknown;
  "fAnnoReply"?: unknown;
  "fAnnoResolve"?: unknown;
  "fAnnoClose"?: unknown;
  "mdBlocks"?: unknown;
  "mdReady"?: unknown;
  "mdQuoteAdd"?: unknown;
  "mdAnnoNos"?: unknown;
  "mdAnnoCompose"?: unknown;
  "mdAnnoThread"?: unknown;
  "mdAnnoAdd"?: unknown;
  "mdAnnoBadge"?: unknown;
  "mdDocTitle"?: unknown;
  "mdMetaText"?: unknown;
  "docFontFamily"?: unknown;
  "docZoom"?: unknown;
  "isOfficeState"?: boolean;
  "isSheetState"?: boolean;
  "xlsMeta"?: React.ReactNode;
  "xlsAddrText"?: React.ReactNode;
  "xlsClear"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "xlsCols"?: readonly {
    "w"?: string | number;
    "name"?: React.ReactNode;
  }[];
  "xlsGrid"?: readonly {
    "num"?: React.ReactNode;
    "cells"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "w"?: string | number;
      "justify"?: string | number;
      "bg"?: string | number;
      "ring"?: string | number;
      "font"?: string | number;
      "weight"?: string | number;
      "badge"?: boolean;
      "badgeClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "badgeTip"?: boolean | string | number;
      "badgeNo"?: React.ReactNode;
      "text"?: React.ReactNode;
    }[];
  }[];
  "xlsSelOn"?: boolean;
  "xlsSelLabel"?: React.ReactNode;
  "xlsQuote"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "xlsAnno"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "xlsAnnoOn"?: boolean;
  "xlsThreadOn"?: boolean;
  "xlsSheets"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "color"?: string | number;
    "weight"?: string | number;
    "name"?: React.ReactNode;
  }[];
  "xlsAddSheet"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "isDocxState"?: boolean;
  "docxBlocks"?: unknown;
  "docxTitle"?: unknown;
  "docxMeta"?: unknown;
  "isPptState"?: boolean;
  "pptMeta"?: React.ReactNode;
  "pptSlides"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "no"?: React.ReactNode;
    "title"?: React.ReactNode;
  }[];
  "isImageState"?: boolean;
  "imageMeta"?: readonly {
    "k"?: React.ReactNode;
    "v"?: React.ReactNode;
  }[];
  "isBinaryState"?: boolean;
  "binaryMeta"?: React.ReactNode;
  "openWithSystem"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "isFileEmpty"?: boolean;
  "brandLight"?: boolean;
  "brandDark"?: boolean;
  "fileEmptyTitle"?: React.ReactNode;
  "fileEmptySub"?: React.ReactNode;
  "panelIsSurface"?: boolean;
  "panelSurfKind"?: unknown;
  "panelSurfEmpty"?: unknown;
  "panelNarrow"?: unknown;
  "surfUrl"?: unknown;
  "surfTitle"?: unknown;
  "onWebState"?: unknown;
  "ctxLedgerVM"?: unknown;
  "captureFn"?: unknown;
  "floatResizeStart"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface WorkbenchFloatTemplateSlots {
  SurfaceContent?: React.ReactNode;
  FilesContent?: React.ReactNode;
  MediaContent?: React.ReactNode;
  StructuredContent?: React.ReactNode;
  ImageStage?: React.ReactNode;
  ImageContent?: React.ReactNode;
  PanelContent?: (props: {
    "onSentCap"?: unknown;
    "onTipEnter"?: unknown;
    "onTipLeave"?: unknown;
    "fileIconMode"?: unknown;
    "mode"?: unknown;
    "surface"?: unknown;
    "bind"?: unknown;
    "sessTitle"?: unknown;
    "selection"?: unknown;
    "onToast"?: unknown;
    "onCross"?: unknown;
    "composerKit"?: unknown;
  }) => React.ReactNode;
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
  Blocks?: (props: {
    "onToast"?: unknown;
    "blocks"?: unknown;
    "onReady"?: unknown;
    "onQuote"?: unknown;
    "annos"?: unknown;
    "annoCompose"?: unknown;
    "annoThread"?: unknown;
    "onAnnotate"?: unknown;
    "onBadge"?: unknown;
    "onAnnoInput"?: unknown;
    "onAnnoSubmit"?: unknown;
    "onAnnoCancel"?: unknown;
    "onAnnoReply"?: unknown;
    "onAnnoResolve"?: unknown;
    "onAnnoClose"?: unknown;
    "docTitle"?: unknown;
    "meta"?: unknown;
    "width"?: unknown;
    "pad"?: unknown;
    "badgeLeft"?: unknown;
    "font"?: unknown;
    "zoom"?: unknown;
  }) => React.ReactNode;
  WorkbenchSurface?: (props: {
    "kind"?: unknown;
    "empty"?: unknown;
    "narrow"?: unknown;
    "url"?: unknown;
    "pageTitle"?: unknown;
    "onWebState"?: unknown;
    "ledger"?: unknown;
    "onToast"?: unknown;
    "onCapture"?: unknown;
  }) => React.ReactNode;
}
export function WorkbenchFloatTemplate({
  values,
  slots = {}
}: {
  values: WorkbenchFloatTemplateValues;
  slots?: WorkbenchFloatTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const strip = useWorkbenchTabScroll(values.panelTabs?.find(tab => tab.activeFlag === '1')?.key, values.panelTabs?.length ?? 0)
  return <>
    <div data-screen-label="悬浮会话窗口" style={{
      "position": "fixed",
      "left": values.floatXPx,
      "top": values.floatYPx,
      "width": values.floatWPx,
      "height": values.floatHPx,
      "display": "flex",
      "flexDirection": "column",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-strong)",
      "borderRadius": "12px",
      "boxShadow": "var(--shadow-float)",
      "zIndex": "90",
      "overflow": "hidden"
    } as CSSProperties}>
      <div onMouseDown={values.floatDragStart} style={{
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "4px",
        "padding": "8px 10px 6px",
        "cursor": "grab",
        "userSelect": "none"
      } as CSSProperties}>
        <div ref={strip} style={{
          "flex": "1",
          "minWidth": "0",
          "display": "flex",
          "alignItems": "center",
          "gap": "2px",
          "overflowX": "auto"
        } as CSSProperties}>
          {(values.panelTabs ?? []).map((tb, index0) => <Fragment key={tb.key ?? index0}>
            <div data-tab-active={tb.activeFlag} onClick={event => { if (!(event.target instanceof Element && event.target.closest('button'))) tb?.click?.(event) }} title={String(tb?.title ?? '')} className={["hbs-workbenchfloat-1"].filter(Boolean).join(' ')} style={{
              "position": "relative",
              "flex": "none",
              "height": "24px",
              "padding": tb.closeLabel ? "0 2px 0 8px" : "0 8px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "gap": "4px",
              "cursor": "pointer",
              "background": tb?.bg
            } as CSSProperties}>
              <button type="button" aria-current={tb.activeFlag === '1' ? 'true' : undefined} onClick={tb?.click} className="hbs-workbenchfloat-tab-trigger" style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "6px",
                "height": "100%",
                "minWidth": "0",
                "padding": "0",
                "border": "0",
                "background": "transparent",
                "cursor": "pointer"
              } as CSSProperties}>
                <span style={{
                  "position": "relative",
                  "flex": "none",
                  "display": "inline-flex"
                } as CSSProperties}>
                  <BrowserPageTabIcon controlled={tb.aiCursor} faviconUrl={tb.faviconUrl} color={tb.color} p1={tb.p1} p2={tb.p2} />
                  {Boolean(tb?.aiDot) && <>
                    <span aria-label={uiText("AI 正在浏览")} style={{
                      "position": "absolute",
                      "right": "-2px",
                      "top": "-2px",
                      "width": "5px",
                      "height": "5px",
                      "borderRadius": "50%",
                      "background": "var(--accent)",
                      "boxShadow": "0 0 0 1.5px var(--surface-1)"
                    } as CSSProperties} />
                  </>}
                </span>
                <span style={{
                  "fontSize": "12px",
                  "fontWeight": tb?.weight,
                  "color": tb?.color,
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {tb?.name}
                </span>
                {Boolean(tb?.hasBadge) && <>
                  <span style={{
                    "flex": "none",
                    "fontSize": "11px",
                    "fontWeight": "500",
                    "padding": "0 4px",
                    "height": "15px",
                    "lineHeight": "15px",
                    "borderRadius": "12px",
                    "background": "var(--warning-soft)",
                    "color": "var(--warning-text)"
                  } as CSSProperties}>
                    {tb?.badge}
                  </span>
                </>}
                {tb.headless && <span style={{ fontSize: 10, color: 'var(--text-faint)' }}>{uiText('无头')}</span>}
              </button>
              {tb.closeLabel && <button type="button" aria-label={tb.closeLabel} onClick={tb.close} className="hbs-workbenchfloat-close" style={{ flex: 'none', width: 22, height: 22, borderRadius: 5, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-tertiary)', cursor: 'pointer' }}>×</button>}
            </div>
          </Fragment>)}
        </div>
        {Boolean(values.onNewTabClick) && <button type="button" aria-label={values.newTabLabel ?? uiText("新建标签页")} onMouseEnter={values.tipNewSurf?.enter} onMouseLeave={values.tipNewSurf?.leave} onClick={values.onNewTabClick} className={["hbs-workbenchfloat-2"].filter(Boolean).join(' ')} style={{
          "width": "24px",
          "height": "24px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "flex": "none"
        } as CSSProperties}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="M5 12h14" />
            <path d="M12 5v14" />
          </svg>
        </button>}
        <button type="button" aria-label={uiText("放大为全页")} data-hbs-tooltip={uiText("放大为全页")} onClick={values.zoomTab} className={["hbs-workbenchfloat-2"].filter(Boolean).join(' ')} style={{
          "width": "24px",
          "height": "24px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "flex": "none"
        } as CSSProperties}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 3h6v6" />
            <path d="M9 21H3v-6" />
            <path d="M21 3l-7 7" />
            <path d="M3 21l7-7" />
          </svg>
        </button>
        <button type="button" aria-label={uiText("最小化")} data-hbs-tooltip={uiText("最小化")} onClick={values.floatMinimize} className={["hbs-workbenchfloat-3"].filter(Boolean).join(' ')} style={{
          "width": "24px",
          "height": "24px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "flex": "none"
        } as CSSProperties}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <path d="M5 12h14" />
          </svg>
        </button>
        <button type="button" aria-label={uiText("重新停靠")} data-hbs-tooltip={uiText("重新停靠")} onClick={values.toDock} className={["hbs-workbenchfloat-4"].filter(Boolean).join(' ')} style={{
          "width": "24px",
          "height": "24px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "flex": "none"
        } as CSSProperties}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <path d="M15 3v18" />
          </svg>
        </button>
        <button type="button" aria-label={uiText("关闭")} data-hbs-tooltip={uiText("关闭")} onClick={values.closePanel} className={["hbs-workbenchfloat-5"].filter(Boolean).join(' ')} style={{
          "width": "24px",
          "height": "24px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "flex": "none"
        } as CSSProperties}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </div>
      {Boolean(values.panelNoTabs) && <>
        <div data-screen-label="悬浮面板空态 工作面启动器" style={{
          "flex": "1",
          "minHeight": "0",
          "display": "flex",
          "flexDirection": "column",
          "alignItems": "center",
          "justifyContent": "center",
          "gap": "2px",
          "padding": "16px 14px"
        } as CSSProperties}>
          {(values.launcherItems ?? []).map((lc, index1) => <Fragment key={index1}>
            <button type="button" onClick={lc?.click} className={["hbs-workbenchfloat-6"].filter(Boolean).join(' ')} style={{
              "width": "100%",
              "maxWidth": "260px",
              "display": "flex",
              "alignItems": "center",
              "gap": "11px",
              "height": "32px",
              "padding": "0 11px",
              "borderRadius": "8px",
              "cursor": "pointer"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d={lc?.p1 as React.ComponentProps<"path">["d"]} />
                <path d={lc?.p2 as React.ComponentProps<"path">["d"]} />
              </svg>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "textAlign": "left",
                "fontSize": "12.5px",
                "color": "var(--text-primary)",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {lc?.name}
              </span>
              <span style={{
                "flex": "none",
                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                "fontSize": "11px",
                "color": "var(--text-faint)"
              } as CSSProperties}>
                {lc?.key}
              </span>
            </button>
          </Fragment>)}
        </div>
      </>}
      {Boolean(values.panelIsSession) && <>
        <div style={{
          "flex": "none",
          "height": "28px",
          "display": "flex",
          "alignItems": "center",
          "gap": "7px",
          "padding": "0 12px",
          "borderBottom": "1px solid var(--border-subtle)"
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="M6 3v10a3 3 0 0 0 3 3h9" />
            <path d="M15 13l3 3-3 3" />
          </svg>
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap",
            "fontSize": "11.5px",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            {/* 与母版的出入：母版这里是写死的样例标题，真值是这条侧边会话的父会话 */}
            {values.panelSessParentTitle ? <>
              {uiText("侧边会话 · 跟随「")}
              <span style={{
                "color": "var(--text-secondary)"
              } as CSSProperties}>
                {values.panelSessParentTitle}
              </span>
              {"」"}
            </> : uiText("侧边会话")}
          </span>
          <button type="button" onClick={values.openSideInMain} style={{
            "display": "inline-block",
            "flex": "none",
            "fontSize": "11.5px",
            "color": "var(--accent)",
            "cursor": "pointer"
          } as CSSProperties}>
            {uiText("在主区打开")}
          </button>
        </div>
        {!slots.SurfaceContent && <div style={{
          "flex": "1",
          "minHeight": "0",
          "minWidth": "0",
          "display": "grid",
          "gridTemplateRows": "minmax(0,1fr)",
          "gridTemplateColumns": "minmax(0,1fr)",
          "overflow": "hidden"
        } as CSSProperties}>
          <div className="sc-host" data-sc-name="鸿宝书 面板内容">
            {slots.PanelContent?.({
              "onSentCap": values.openSentCap,
              "onTipEnter": values.capTipEnter,
              "onTipLeave": values.capTipLeave,
              "fileIconMode": values.fileIconMode,
              "mode": "session",
              "surface": values.view,
              "bind": values.panelBind,
              "sessTitle": values.panelSessTitle,
              "selection": values.panelSelection,
              "onToast": values.toastFn,
              "onCross": values.crossToMain,
              "composerKit": values.composerKit
            })}
          </div>
        </div>}
      </>}
      {slots.SurfaceContent ?? <>
      {Boolean(values.panelIsFiles) && (slots.FilesContent ?? <WorkbenchFilesContent values={values} slots={slots} />)}
      {Boolean(values.panelIsSurface) && <>
        <div style={{
          "flex": "1",
          "minHeight": "0",
          "display": "grid",
          "gridTemplateRows": "minmax(0,1fr)",
          "gridTemplateColumns": "minmax(0,1fr)",
          "overflow": "hidden"
        } as CSSProperties}>
          <div className="sc-host" data-sc-name="鸿宝书 工作面 Surface">
            {slots.WorkbenchSurface?.({
              "kind": values.panelSurfKind,
              "empty": values.panelSurfEmpty,
              "narrow": values.panelNarrow,
              "url": values.surfUrl,
              "pageTitle": values.surfTitle,
              "onWebState": values.onWebState,
              "ledger": values.ctxLedgerVM,
              "onToast": values.toastFn,
              "onCapture": values.captureFn
            })}
          </div>
        </div>
      </>}
      </>}
      <div onMouseDown={values.floatResizeStart} title={uiText("调整尺寸")} style={{
        "position": "absolute",
        "right": "0",
        "bottom": "0",
        "width": "16px",
        "height": "16px",
        "cursor": "nwse-resize",
        "display": "flex",
        "alignItems": "flex-end",
        "justifyContent": "flex-end",
        "padding": "3px",
        "color": "var(--text-faint)"
      } as CSSProperties}>
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2">
          <path d="M9 1 1 9" />
          <path d="M9 5 5 9" />
        </svg>
      </div>
    </div>
  </>;
}
