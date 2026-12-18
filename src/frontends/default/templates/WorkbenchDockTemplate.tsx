// SPDX-License-Identifier: MPL-2.0
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { Check } from 'lucide-react'
import { usePrototypeText } from '@/i18n/usePrototypeText';
import brandInverse from '@/assets/brand/hongbaoshu-mark-inverse.png'
import brandStandard from '@/assets/brand/hongbaoshu-mark.png'
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, memo, type CSSProperties, type ReactNode } from 'react';
import type * as React from 'react';
import './WorkbenchDockTemplate.css';
import { useWorkbenchFileTreeResize } from '../workbench/useWorkbenchFileTreeResize';
import { BrowserPageTabIcon } from '../workbench/BrowserPageTabIcon'
import { useWorkbenchTabScroll } from '../workbench/useWorkbenchTabScroll'
export type WorkbenchDockTemplateValues = {
  "dockWidthPx"?: string | number;
  "dockHeightPx"?: string | number;
  "dockSide"?: 'right' | 'bottom';
  "dockResizeStart"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "dockResizeReset"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "dockSeamEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "dockSeamLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "dockSeamLine"?: string | number;
  "dockSeamTip"?: boolean;
  "panelNoTabs"?: boolean;
  "launcherItems"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "p1"?: string | number;
    "p2"?: string | number;
    "name"?: React.ReactNode;
    "key"?: React.ReactNode;
  }[];
  "panelHasTabs"?: boolean;
  "panelTabs"?: readonly {
    key?: string;
    aiCursor?: boolean;
    faviconUrl?: string;
    headless?: boolean;
    closeLabel?: string;
    "activeFlag"?: string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "title"?: string | number;
    "bg"?: string | number;
    "color"?: string | number;
    "p1"?: string | number;
    "p2"?: string | number;
    "aiDot"?: boolean;
    "isSide"?: boolean;
    "showLabel"?: boolean;
    "weight"?: string | number;
    "nameMax"?: string | number;
    "name"?: React.ReactNode;
    "hasBadge"?: boolean;
    "badge"?: React.ReactNode;
    "hasSwitch"?: boolean;
    "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "close"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "tipNewSurf"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "newTabLabel"?: string;
  "onNewTabClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "togglePanelMenu"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "closePanelMenu"?: () => void;
  "panelMenuBg"?: string | number;
  "panelMenuOpen"?: boolean;
  "surfaceItems"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "hoverBg"?: string | number;
    "color"?: string | number;
    "p1"?: string | number;
    "p2"?: string | number;
    "name"?: React.ReactNode;
    "key"?: React.ReactNode;
    "divider"?: boolean;
  }[];
  "tipZoom"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "zoomTab"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  /** 放大态：这张停靠面板铺满整行，没有拖宽手柄，「放大」那颗钮变成「收回」。 */
  "panelZoomed"?: boolean;
  "panelIsSession"?: boolean;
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
  "diffCrumbPath"?: string | number;
  "diffHasSelection"?: boolean;
  "diffNoSelection"?: boolean;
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
  "panelIsFiles"?: boolean;
  "crumbs"?: readonly {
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
  "openExternal"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "fileDirty"?: boolean;
  "fileDirtyLabel"?: React.ReactNode;
  "pfTreeOn"?: boolean | string | number | boolean;
  "tipFileTree"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "pfTreeToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "pfTreeColor"?: string | number;
  "pfTreeBg"?: string | number;
  "crumbPath"?: unknown;
  /* 与母版的出入（2026-09-16，母版待跟）：这条文件行改成常驻，空态顶着工作区根路径，
     于是要有一个「有没有文件可操作」的守卫值：空态不出外部编辑器和 ⋯，免得点了静默无反应（PROMPT-W7轮）。 */
  "fileToolsOn"?: boolean;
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
  "fileCopied"?: boolean;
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
  /* 与母版的出入（2026-09-16，母版待跟）：代码 / 变更正文行的几何与折行交给这一组值。
     母版在停靠面板和两张全页里各写了一套字号行距（11/12/1.6 对 11.5/12.5/1.65），同一个文件在两态下
     每行差 1.5px；行号槽还一边是 34+8、一边是 40 + 一个失效的四值简写。现在统一成一套，并补上
     「自动换行」开关：关掉时整行按 max-content 撑开走横向滚动，行号槽 sticky 钉在左边（PROMPT-W6轮）。 */
  "codeRowMin"?: string | number;
  "codeWhite"?: CSSProperties["whiteSpace"];
  "codeBreak"?: CSSProperties["overflowWrap"];
  "gutterStick"?: CSSProperties["position"];
  "gutterBg"?: string | number;
  "metaIndent"?: string | number;
  "gutterWidth"?: string | number;
  "gutterPad"?: string | number;
  "codeIndentPad"?: string | number;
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
};
export interface WorkbenchDockTemplateSlots {
  SurfaceContent?: React.ReactNode;
  PreviewActions?: React.ReactNode;
  FilesContent?: React.ReactNode;
  MediaContent?: React.ReactNode;
  StructuredContent?: React.ReactNode;
  OfficePreview?: (props: { children: React.ReactNode }) => React.ReactNode;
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
/** 与母版的出入（2026-09-16，母版待跟）：母版把这条 tab 栏内联写在「停靠面板」里，这里抽成共用片段——
    Files / Diff 的放大态要挂同一条（PROMPT-W5轮），抽出来才只有一份，两边不会跑偏。 */
export function WorkbenchPanelTabs({
  values
}: {
  values: WorkbenchDockTemplateValues;
}) {
  const uiText = usePrototypeText();
  const strip = useWorkbenchTabScroll(values.panelTabs?.find(tab => tab.activeFlag === '1')?.key, values.panelTabs?.length ?? 0)
  return <>
    <div data-screen-label="面板 tab 栏" style={{
      "flex": "none",
      "height": "44px",
      "display": "flex",
      "alignItems": "center",
      "gap": "2px",
      "padding": "0 6px",
      "borderBottom": "1px solid var(--border-subtle)"
    } as CSSProperties}>
      <div ref={strip} style={{
        "flex": "1",
        "minWidth": "0",
        "display": "flex",
        "alignItems": "center",
        "gap": "2px",
        "overflowX": "auto"
      } as CSSProperties}>
        {(values.panelTabs ?? []).map((tb, index1) => <Fragment key={tb.key ?? index1}>
          <div data-tab-active={tb?.activeFlag} onClick={event => { if (!(event.target instanceof Element && event.target.closest('button'))) tb?.click?.(event) }} title={tb?.title as React.ComponentProps<"div">["title"]} className={["hbs-block", "hbs-workbenchdock-2"].filter(Boolean).join(' ')} style={{
            "position": "relative",
            "flex": "none",
            "height": "26px",
            "padding": "0 2px 0 8px",
            "borderRadius": "7px",
            "display": "flex",
            "alignItems": "center",
            "gap": "4px",
            "cursor": "pointer",
            "background": tb?.bg
          } as CSSProperties}>
            <button type="button" aria-current={tb?.activeFlag === '1' ? 'true' : undefined} aria-label={!tb?.showLabel ? (typeof tb?.name === 'string' && tb.name ? tb.name : typeof tb?.title === 'string' && tb.title ? tb.title : undefined) : undefined} onClick={tb?.click} className="hbs-workbench-tab-trigger" style={{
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
              {Boolean(tb?.isSide) && <>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-label={uiText("子会话")} style={{
                  "flex": "none",
                  "marginRight": "-2px"
                } as CSSProperties}>
                  <path d="M6 4v8a3 3 0 0 0 3 3h8" />
                  <path d="m14 11 3 4-3 4" />
                </svg>
              </>}
              {Boolean(tb?.showLabel) && <>
                <span style={{
                  "fontSize": "12px",
                  "fontWeight": tb?.weight,
                  "color": tb?.color,
                  "whiteSpace": "nowrap",
                  "maxWidth": tb?.nameMax,
                  "overflow": "hidden",
                  "textOverflow": "ellipsis"
                } as CSSProperties}>
                  {tb?.name}
                </span>
              </>}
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
              {tb.headless && tb.showLabel && <span style={{ fontSize: 10, color: 'var(--text-faint)' }}>{uiText('无头')}</span>}
            </button>
            {Boolean(tb?.hasSwitch) && <>
              <button type="button" aria-label={uiText("切换会话")} onClick={tb?.pick} className={["hbs-handle", "hbs-workbenchdock-3"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "width": "24px",
                "height": "24px",
                "borderRadius": "5px",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "color": "var(--text-tertiary)"
              } as CSSProperties}>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            </>}
            <button type="button" aria-label={tb.closeLabel ?? uiText("关闭（不会销毁对象）")} onClick={tb?.close} title={tb.closeLabel ?? uiText("关闭（不会销毁对象）")} className={["hbs-handle", "hbs-workbenchdock-4"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "24px",
              "height": "24px",
              "borderRadius": "5px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
        </Fragment>)}
      </div>
      <div style={{
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "2px"
      } as CSSProperties}>
        <div style={{
          "position": "relative",
          "flex": "none"
        } as CSSProperties}>
          <button type="button" aria-label={values.newTabLabel ?? uiText("新开工作面")} onMouseEnter={values.tipNewSurf?.enter} onMouseLeave={values.tipNewSurf?.leave} onClick={values.onNewTabClick ?? values.togglePanelMenu} className={["hbs-workbenchdock-5"].filter(Boolean).join(' ')} style={{
            "width": "24px",
            "height": "24px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)",
            "background": values.panelMenuBg
          } as CSSProperties}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <path d="M5 12h14" />
              <path d="M12 5v14" />
            </svg>
          </button>
          {Boolean(values.panelMenuOpen) && <>
            <AnchoredPopup onDismiss={values.closePanelMenu} style={{
              "position": "absolute",
              "right": "0",
              "top": "28px",
              "width": "max-content",
              "minWidth": "168px",
              "background": "var(--surface-elevated)",
              "border": "1px solid var(--border-subtle)",
              "borderRadius": "11px",
              "boxShadow": "var(--shadow-pop)",
              "padding": "5px",
              "zIndex": "95"
            } as CSSProperties}>
              {(values.surfaceItems ?? []).map((sf, index2) => <Fragment key={index2}>
                <button type="button" onClick={sf?.click} className={["hbs-workbenchdock-6"].filter(Boolean).join(' ')} style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "9px",
                  "height": "30px",
                  "padding": "0 9px",
                  "borderRadius": "7px",
                  "textAlign": "left",
                  "cursor": "pointer",
                  "--hbs-workbenchdock-6-background": sf?.hoverBg
                } as CSSProperties}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={sf?.color as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d={sf?.p1 as React.ComponentProps<"path">["d"]} />
                    <path d={sf?.p2 as React.ComponentProps<"path">["d"]} />
                  </svg>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "12.5px",
                    "color": sf?.color,
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {sf?.name}
                  </span>
                  <span style={{
                    "flex": "none",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "11px",
                    "color": "var(--text-faint)"
                  } as CSSProperties}>
                    {sf?.key}
                  </span>
                </button>
                {Boolean(sf?.divider) && <>
                  <div style={{
                    "height": "1px",
                    "background": "var(--border-subtle)",
                    "margin": "5px 9px"
                  } as CSSProperties} />
                </>}
              </Fragment>)}
            </AnchoredPopup>
          </>}
        </div>
        <button type="button" aria-label={values.panelZoomed ? uiText("收回工作面板") : uiText("放大为全页")} onMouseEnter={values.tipZoom?.enter} onMouseLeave={values.tipZoom?.leave} onClick={values.zoomTab} className={["hbs-workbenchdock-7"].filter(Boolean).join(' ')} style={{
          "width": "24px",
          "height": "24px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          {values.panelZoomed ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 4v16" />
            <path d="M9 12h11" />
            <path d="m15 7 5 5-5 5" />
          </svg> : <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 3h6v6" />
            <path d="M9 21H3v-6" />
            <path d="M21 3l-7 7" />
            <path d="M3 21l7-7" />
          </svg>}
        </button>
      </div>
    </div>
  </>;
}

/** 与母版的出入（2026-09-16，母版待跟）：停靠与放大两种形态共用这一条文件行（PROMPT-W5轮）。
 *  母版是两套并行实现（停靠那条 + Files 全页顶栏），控件集合、顺序、字号、间距都不一样，切换形态时整行会拖。
 *  这里定一套：文件树钮 → 文件图标 → 面包屑 → 预览/源码 → 变更 → 批注 → 快速打开 → 加入上下文 → 复制 → 外部编辑器 → 更多。
 *  文件树和就地变更在停靠、放大时保持同一行为。 */
export function WorkbenchPanelFileRow({
  values,
  slots = {}
}: {
  values: WorkbenchDockTemplateValues;
  slots?: WorkbenchDockTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="工作面 文件行" style={{
      "containerType": "inline-size",
      "containerName": "file-row",
      "flex": "none",
      "height": "32px",
      "display": "flex",
      "alignItems": "center",
      "gap": "6px",
      "padding": "0 10px",
      "borderBottom": "1px solid var(--border-subtle)",
      "overflow": "hidden"
    } as CSSProperties}>
      <button type="button" aria-label={uiText("文件树")} aria-pressed={values.pfTreeOn as React.AriaAttributes["aria-pressed"]} onMouseEnter={values.tipFileTree?.enter} onMouseLeave={values.tipFileTree?.leave} onClick={values.pfTreeToggle} className={["hbs-panelrow-1"].filter(Boolean).join(' ')} style={{
        "flex": "none",
        "width": "22px",
        "height": "22px",
        "borderRadius": "6px",
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "center",
        "cursor": "pointer",
        "color": values.pfTreeColor,
        "background": values.pfTreeBg
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          <path d="M9 3v18" />
        </svg>
      </button>
      {/* 与母版的出入（2026-09-16，母版待跟）：空态也要有图标。文件图标是 slot 画的，没文件时喂不出东西，
          就用一枚同为 16px 的目录图标顶着——两态同宽，打开文件时右边的面包屑不会横向跳（PROMPT-W7轮）。 */}
      {Boolean(values.crumbPath) ? <div className="sc-host" data-sc-name="鸿宝书 文件图标">
        {slots.FileIcon?.({
          "kind": "file",
          "path": values.crumbPath,
          "size": "16",
          "mode": values.fileIconMode
        })}
      </div> : <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
        "flex": "none"
      } as CSSProperties}>
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
      </svg>}
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "5px",
        "flex": "1",
        "minWidth": "0",
        "overflow": "hidden"
      } as CSSProperties}>
        {(values.crumbs ?? []).map((c, index0) => <Fragment key={index0}>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "5px",
            "flex": c?.flexRule,
            "minWidth": c?.minW
          } as CSSProperties}>
            <button type="button" onClick={c?.click} title={c?.full as React.ComponentProps<"button">["title"]} style={{
              "display": "inline-block",
              "fontSize": "12px",
              "color": c?.color,
              "fontWeight": c?.weight,
              "cursor": c?.cursor,
              "whiteSpace": "nowrap",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "minWidth": "0"
            } as CSSProperties}>
              {c?.name}
            </button>
            {Boolean(c?.sep) && <>
              <span style={{
                "fontSize": "12px",
                "color": "var(--text-faint)"
              } as CSSProperties}>
                {"/"}
              </span>
            </>}
          </div>
        </Fragment>)}
      </div>
      {slots.PreviewActions}
      {Boolean(values.fileDirty) && <>
        <span style={{
          "flex": "none",
          "height": "16px",
          "padding": "0 5px",
          "borderRadius": "4px",
          "display": "flex",
          "alignItems": "center",
          "fontSize": "10.5px",
          "color": "var(--warning-text)",
          "background": "var(--warning-soft)",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {values.fileDirtyLabel}
        </span>
      </>}
      {Boolean(values.isMarkdownFile) && <>
        <button type="button" aria-label={values.mdToggleLabel as React.AriaAttributes["aria-label"]} onClick={values.mdToggle} className={["hbs-panelrow-2"].filter(Boolean).join(' ')} style={{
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
          {Boolean(values.mdBtnShowCode ?? values.isMdRender) && <>
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="m18 16 4-4-4-4" />
              <path d="m6 8-4 4 4 4" />
              <path d="m14.5 4-5 16" />
            </svg>
          </>}
          {Boolean(values.mdIsSource) && <>
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </>}
        </button>
      </>}
      {Boolean(values.pfHasDiff) && <>
        <button type="button" aria-label={values.pfDiffLabel as React.AriaAttributes["aria-label"]} aria-pressed={values.pfDiffOn as React.AriaAttributes["aria-pressed"]} onClick={values.pfDiffToggle} className={["hbs-panelrow-3"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "height": "22px",
          "padding": "0 8px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "gap": "5px",
          "cursor": "pointer",
          "fontSize": "11.5px",
          "color": values.pfDiffColor,
          "fontWeight": values.pfDiffWeight,
          "background": values.pfDiffBg
        } as CSSProperties}>
          {Boolean(values.pfWide) && <>
            <span>
              {uiText("变更")}
            </span>
          </>}
          <span style={{
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
            "fontSize": "10.5px",
            "color": "var(--success)"
          } as CSSProperties}>
            {values.pfAdd}
          </span>
          {Boolean(values.pfWide) && <>
            <span style={{
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "10.5px",
              "color": "var(--danger)"
            } as CSSProperties}>
              {values.pfDel}
            </span>
          </>}
        </button>
      </>}
      {Boolean(values.pfWrapToggleOn) && <>
        <button
          type="button"
          aria-label={uiText("自动换行")}
          aria-pressed={Boolean(values.codeWrapOn)}
          data-hbs-tooltip={uiText("自动换行")}
          onClick={values.toggleFileWrap}
          className="hbs-panelrow-wrap"
        >
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h18" />
            <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
            <path d="m16 16-2 2 2 2" />
            <path d="M3 18h4" />
          </svg>
        </button>
      </>}
      {Boolean(values.fileAnnoCtaOn) && <>
        <button type="button" aria-label={values.fileAnnoCtaLabel as React.AriaAttributes["aria-label"]} onClick={values.fileAnnoSend} className={["hbs-panelrow-4"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "height": "22px",
          "padding": "0 8px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "gap": "5px",
          "cursor": "pointer",
          "fontSize": "11.5px",
          "color": "var(--accent)",
          "background": "var(--accent-soft)",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
          <span>
            {values.fileAnnoCtaText}
          </span>
        </button>
      </>}
      <button type="button" aria-label={uiText("快速打开（Ctrl+P）")} data-hbs-tooltip={uiText("快速打开")} data-hbs-tooltip-shortcut="Ctrl+P" onClick={values.quickOpen} className={["hbs-panelrow-5"].filter(Boolean).join(' ')} style={{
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
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
      </button>
      {Boolean(values.fileCtxOn) && <>
        <button type="button" aria-label={uiText("加入会话上下文")} onMouseEnter={values.tipFileCtx?.enter} onMouseLeave={values.tipFileCtx?.leave} onClick={values.addFileToCtx} className={["hbs-panelrow-6"].filter(Boolean).join(' ')} style={{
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
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            <path d="M9 10h6" />
            <path d="M12 7v6" />
          </svg>
        </button>
      </>}
      {Boolean(values.fileCopyOn) && <>
        <button type="button" aria-label={uiText(values.fileCopied ? "已复制" : "复制内容")} data-copied={values.fileCopied ? "" : undefined} data-hbs-tooltip={!values.tipFileCopy ? uiText(values.fileCopied ? "已复制" : "复制文件内容") : undefined} onMouseEnter={values.tipFileCopy?.enter} onMouseLeave={values.tipFileCopy?.leave} onClick={values.copyFileContent} className={["hbs-panelrow-7"].filter(Boolean).join(' ')} style={{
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
          {values.fileCopied ? <Check size={12} aria-hidden="true" /> : <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>}
        </button>
      </>}
      {/* 与母版的出入（2026-09-16，母版待跟）：这两颗是文件动作，空态没有作用对象，
          点了只会静默无反应（moreFileActions 自己就带着 if (path) 空跑），
          所以和变更行的 diffShowWork 一样由一道守卫统一收掉（PROMPT-W7轮）。 */}
      {Boolean(values.fileToolsOn) && <>
      <button type="button" aria-label={uiText("使用系统默认应用打开")} data-hbs-tooltip={uiText("使用系统默认应用打开")} onClick={values.openExternal} className={["hbs-panelrow-9"].filter(Boolean).join(' ')} style={{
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
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15 3h6v6" />
          <path d="M10 14 21 3" />
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
        </svg>
      </button>
      <button type="button" aria-label={uiText("更多")} onMouseEnter={values.tipFileMore?.enter} onMouseLeave={values.tipFileMore?.leave} onClick={values.moreFileActions} className={["hbs-panelrow-8"].filter(Boolean).join(' ')} style={{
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
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="12" cy="12" r="1" />
          <circle cx="19" cy="12" r="1" />
          <circle cx="5" cy="12" r="1" />
        </svg>
      </button>
      </>}
    </div>
  </>;
}

/** 与母版的出入（2026-09-16，母版待跟）：停靠与放大共用这一条变更行（PROMPT-W5轮）。
 *  以母版 Diff 全页那条为准，另补一颗「切换文件」（停靠那边原来只能靠它换文件），并把闲置标题改读 panelDiffName
 *  （「不是 Git 仓库 / 正在读取变更… / 没有待审阅的变更」这三句原本只在停靠侧出）。两边共用同一层 diffShowWork 守卫，
 *  所以控件增减只由数据决定，不再由形态决定。 */
export function WorkbenchDockTemplate({
  values,
  slots = {}
}: {
  values: WorkbenchDockTemplateValues;
  slots?: WorkbenchDockTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const isBottomDock = !values.panelZoomed && values.dockSide === 'bottom';
  return <>
    {/* 与母版的出入（2026-09-16，母版待跟）：停靠面板补上边线、tab 栏 34 → 44，跟会话上下文栏同高（PROMPT-W1轮）；
        放大态不再换成母版的「放大工作面」标题顶栏，而是这张面板本身铺满整行（panelZoomed，PROMPT-W2轮）——
        放大 / 收回时头部不换样子，只有宽度在动。 */}
    <div data-screen-label="停靠面板" data-dock-side={isBottomDock ? 'bottom' : 'right'} style={{
      "position": "relative",
      "flex": "none",
      "width": isBottomDock ? "100%" : values.dockWidthPx,
      ...(isBottomDock ? { "height": values.dockHeightPx, "minHeight": "0" } : {}),
      "display": "flex",
      "borderLeft": isBottomDock ? "none" : "1px solid var(--border-subtle)",
      "borderTop": isBottomDock ? "1px solid var(--border-subtle)" : "var(--hbs-pane-top-border, 1px) solid var(--border-subtle)",
      "borderRadius": values.panelZoomed ? "var(--hbs-pane-radius, 10px 0 0 0)" : "0",
      "minWidth": "0"
    } as CSSProperties}>
      {!values.panelZoomed && <>
      <div data-hbs-resize-handle="dock" onMouseDown={values.dockResizeStart} onDoubleClick={values.dockResizeReset} onMouseEnter={values.dockSeamEnter} onMouseLeave={values.dockSeamLeave} style={isBottomDock ? ({
        "position": "absolute",
        "left": "0",
        "right": "0",
        "top": "-4px",
        "height": "9px",
        "cursor": "row-resize",
        "zIndex": "20"
      } as CSSProperties) : ({
        "position": "absolute",
        "left": "-4px",
        "top": "0",
        "bottom": "0",
        "width": "9px",
        "cursor": "col-resize",
        "zIndex": "20"
      } as CSSProperties)}>
        <div style={isBottomDock ? ({
          "position": "absolute",
          "top": "3px",
          "left": "50%",
          "transform": "translateX(-50%)",
          "width": "52px",
          "height": "3px",
          "borderRadius": "2px",
          "background": values.dockSeamLine,
          "transition": "background 120ms ease"
        } as CSSProperties) : ({
          "position": "absolute",
          "left": "3px",
          "top": "50%",
          "transform": "translateY(-50%)",
          "width": "3px",
          "height": "52px",
          "borderRadius": "2px",
          "background": values.dockSeamLine,
          "transition": "background 120ms ease"
        } as CSSProperties)} />
        {Boolean(values.dockSeamTip) && <>
          <div style={isBottomDock ? ({
            "position": "absolute",
            "bottom": "12px",
            "left": "50%",
            "transform": "translateX(-50%)",
            "padding": "3px 8px",
            "borderRadius": "6px",
            "background": "var(--text-primary)",
            "color": "var(--surface-1)",
            "fontSize": "11px",
            "lineHeight": "1.5",
            "whiteSpace": "nowrap",
            "pointerEvents": "none",
            "boxShadow": "var(--shadow-pop)"
          } as CSSProperties) : ({
            "position": "absolute",
            "left": "14px",
            "top": "50%",
            "transform": "translateY(-50%)",
            "padding": "3px 8px",
            "borderRadius": "6px",
            "background": "var(--text-primary)",
            "color": "var(--surface-1)",
            "fontSize": "11px",
            "lineHeight": "1.5",
            "whiteSpace": "nowrap",
            "pointerEvents": "none",
            "boxShadow": "var(--shadow-pop)"
          } as CSSProperties)}>
            {isBottomDock ? uiText("调整高度") : uiText("调整宽度")}
          </div>
        </>}
      </div>
      </>}
      <div style={{
        "flex": "1",
        "minWidth": "0",
        "display": "flex",
        "flexDirection": "column",
        "background": "var(--surface-1)"
      } as CSSProperties}>
        {Boolean(values.panelNoTabs) && <>
          <div data-screen-label="面板空态 工作面启动器" style={{
            "flex": "1",
            "minHeight": "0",
            "display": "flex",
            "flexDirection": "column",
            "alignItems": "center",
            "justifyContent": "center",
            "gap": "2px",
            "padding": "24px 20px"
          } as CSSProperties}>
            {(values.launcherItems ?? []).map((lc, index0) => <Fragment key={index0}>
              <button type="button" onClick={lc?.click} className={["hbs-workbenchdock-1"].filter(Boolean).join(' ')} style={{
                "width": "100%",
                "maxWidth": "280px",
                "display": "flex",
                "alignItems": "center",
                "gap": "11px",
                "height": "34px",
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
                  "fontSize": "13px",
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
        {Boolean(values.panelHasTabs) && <>
          <WorkbenchPanelTabs values={values} />
          {slots.SurfaceContent ?? <>
          {Boolean(values.panelIsSession) && <>
            <div style={{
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
            </div>
          </>}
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
        </>}
      </div>
    </div>
  </>;
}

type WorkbenchFileCodeRowProps = Pick<NonNullable<WorkbenchDockTemplateValues['codeLines']>[number], 'num' | 'numColor' | 'bg' | 'bar' | 'tokens' | 'fold' | 'code' | 'text' | 'click'>
  & Pick<WorkbenchDockTemplateValues, 'codeRowMin' | 'gutterStick' | 'gutterBg' | 'gutterWidth' | 'gutterPad' | 'codeIndentPad' | 'codeWhite' | 'codeBreak' | 'metaIndent'>
  & { children?: ReactNode }

// The complete selectable text stays mounted while unrelated panel state changes.
const WorkbenchFileCodeRow = memo(function WorkbenchFileCodeRow(values: WorkbenchFileCodeRowProps) {
  return <div data-file-line={typeof values.num === 'number' ? values.num : undefined} data-code-num={values.num} style={{ position: 'relative' }}>
    {Boolean(values.fold) && <button type="button" onClick={values.click} className="hbs-workbenchdock-24" style={{ display: 'flex', alignItems: 'center', width: '100%', height: '24px', paddingLeft: values.metaIndent, paddingRight: '16px', textAlign: 'left', fontSize: '11.5px', color: 'var(--text-faint)', cursor: 'pointer' } as CSSProperties}>{values.text}</button>}
    {Boolean(values.code) && <div style={{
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
      "width": values.gutterWidth,
      "paddingRight": values.gutterPad,
      "textAlign": "right",
      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
      "fontSize": "11.5px",
      "lineHeight": "1.65",
      "color": values.numColor,
      "userSelect": "none"
    } as CSSProperties}>
      {values.num}
    </div>
    <div style={{
      "flex": "1",
      "minWidth": "0",
      "display": "flex",
      "alignItems": "stretch",
      "background": values.bg
    } as CSSProperties}>
      <div style={{
        "flex": "none",
        "width": "2px",
        "background": values.bar
      } as CSSProperties} />
      <div style={{
        "flex": "1",
        "minWidth": "0",
        "paddingLeft": values.codeIndentPad,
        "paddingRight": "16px",
        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
        "fontSize": "12.5px",
        "lineHeight": "1.65",
        "whiteSpace": values.codeWhite,
        "overflowWrap": values.codeBreak,
        "color": "var(--text-primary)"
      } as CSSProperties}>
        {(values.tokens ?? []).map((token, index) => <span key={index} style={{ color: token.c } as CSSProperties}>{token.s}</span>)}
      </div>
    </div>
    </div>}
    {values.children}
  </div>
})

/** One file viewer for docked, expanded and floating placements. */
export function WorkbenchFilesContent({ values, slots = {} }: { values: WorkbenchDockTemplateValues; slots?: WorkbenchDockTemplateSlots }) {
  const uiText = usePrototypeText();
  const renderOffice = slots.OfficePreview ?? ((props: { children: React.ReactNode }) => props.children);
  const treeResize = useWorkbenchFileTreeResize(Boolean(values.pfTreeOn));
  return <>
    {/* 与母版的出入（2026-09-16，母版待跟）：这条文件行常驻，不再由「有没有打开文件」决定挂不挂。
        以前空态整行不进 DOM，一点开文件凭空多出 32px，把文件树头部和正文一起往下顶；
        空态改由值顶上工作区根路径，和变更行 diffNoSelection 那套闲置态是同一个做法（PROMPT-W7轮）。 */}
    <WorkbenchPanelFileRow values={values} slots={slots} />
    <div ref={treeResize.container} data-workbench-files-body style={{
      "flex": "1",
      "minHeight": "0",
      "display": "flex"
    } as CSSProperties}>
      {Boolean(values.pfTreeOn) && <>
        <div data-workbench-file-tree-pane style={{
          "flex": values.pfTreeFlex,
          "width": treeResize.width,
          "minWidth": "0",
          "minHeight": "0",
          "display": "flex",
          "flexDirection": "column",
          "overflow": "hidden",
          "borderRight": values.pfTreeBd
        } as CSSProperties}>
          <div className="sc-host" data-sc-name="鸿宝书 文件树" style={{ height: '100%', minHeight: 0 }}>
            {slots.FileTree?.({
              "pinned": values.pinnedFiles,
              "nodes": values.fileTree,
              "count": values.fileCount,
              "iconMode": values.fileIconMode,
              "compact": true
            })}
          </div>
        </div>
        <div role="separator" aria-orientation="vertical" aria-label={uiText('调整文件树宽度')} aria-valuemin={treeResize.minimum} aria-valuemax={treeResize.maximum} aria-valuenow={treeResize.width} tabIndex={0} data-hbs-resize-handle="file-tree" className="hbs-file-tree-resize" onMouseDown={treeResize.start} onDoubleClick={treeResize.reset} onKeyDown={treeResize.key} title={uiText('拖动调整宽度，双击恢复默认')}><span /></div>
      </>}
      {Boolean(values.pfBodyOn) && <>
        <div style={{
          "flex": "1",
          "minWidth": "0",
          "minHeight": "0",
          "display": "flex",
          "flexDirection": "column"
        } as CSSProperties}>
          {Boolean(values.pfDiff) && <>
            <div data-workbench-scroll style={{
              "flex": "1",
              "minHeight": "0",
              "overflow": "auto",
              "padding": "4px 0 12px"
            } as CSSProperties}>
              <div style={{
                "padding": "2px 10px 6px",
                "fontSize": "11px",
                "color": "var(--text-tertiary)"
              } as CSSProperties}>
                {values.pfDiffMeta}
              </div>
              {(values.pfDiffLines ?? []).map((dl, index6) => <Fragment key={index6}>
                <div style={{
                  "display": "flex",
                  "alignItems": "stretch",
                  "minWidth": values.codeRowMin,
                  "minHeight": "21px",
                  "background": dl?.bg
                } as CSSProperties}>
                  {/* 这条行的增删底色画在行本身上（另外四处画在行号槽之后的内层），所以行号槽不能吸边：
                      吸边要补不透明底色，那层底色会盖掉这条行的绿 / 红。关掉自动换行时它跟着行一起横向滚走。 */}
                  <div style={{
                    "flex": "none",
                    "width": values.gutterWidth,
                    "paddingRight": values.gutterPad,
                    "textAlign": "right",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "11.5px",
                    "lineHeight": "1.65",
                    "color": "var(--text-faint)",
                    "userSelect": "none"
                  } as CSSProperties}>
                    {dl?.num}
                  </div>
                  <div style={{
                    "flex": "none",
                    "width": "10px",
                    "textAlign": "center",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "12.5px",
                    "lineHeight": "1.65",
                    "color": dl?.c,
                    "userSelect": "none"
                  } as CSSProperties}>
                    {dl?.sign}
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
                    {dl?.text}
                  </div>
                </div>
              </Fragment>)}
            </div>
          </>}
          <div data-workbench-file-preview data-workbench-scroll style={{
            "flex": "1",
            "minHeight": "0",
            "overflow": "auto",
            "display": values.pfPreviewDisplay
          } as CSSProperties}>
            {Boolean(values.isCodeState) && <>
              <div style={{
                "padding": "6px 0 12px"
              } as CSSProperties}>
                {(values.codeLines ?? []).map((ln, index7) => <WorkbenchFileCodeRow key={index7}
                  num={ln?.num} numColor={ln?.numColor} bg={ln?.bg} bar={ln?.bar} tokens={ln?.tokens} fold={ln?.fold} code={ln?.code} text={ln?.text} click={ln?.click}
                  codeRowMin={values.codeRowMin} gutterStick={values.gutterStick} gutterBg={values.gutterBg} gutterWidth={values.gutterWidth} gutterPad={values.gutterPad} codeIndentPad={values.codeIndentPad} codeWhite={values.codeWhite} codeBreak={values.codeBreak} metaIndent={values.metaIndent}>
                  {ln?.bubble || ln?.annoBadge || ln?.annoComposeOn || ln?.annoThreadOn ? <>
                    {Boolean(ln?.bubble) && <>
                      <div data-screen-label="选区浮出工具条" style={{
                        "position": "absolute",
                        "zIndex": "6",
                        "left": values.metaIndent,
                        "top": "calc(100% + 4px)",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "8px",
                        "height": "30px",
                        "padding": "0 8px",
                        "borderRadius": "8px",
                        "background": "var(--surface-elevated)",
                        "border": "1px solid var(--border-subtle)",
                        "boxShadow": "var(--shadow-float)",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        <span style={{
                          "fontSize": "11.5px",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          {uiText("已选 ") + (values.selCountLabel ?? '')}
                        </span>
                        <button type="button" onClick={values.addSelToCtx} className={["hbs-workbenchdock-25"].filter(Boolean).join(' ')} style={{
                          "height": "22px",
                          "padding": "0 9px",
                          "borderRadius": "6px",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "5px",
                          "cursor": "pointer",
                          "background": "var(--accent)",
                          "color": "var(--accent-contrast)",
                          "fontSize": "11.5px",
                          "fontWeight": "500"
                        } as CSSProperties}>
                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                            <path d="M9 10h6" />
                            <path d="M12 7v6" />
                          </svg>
                          <span>
                            {values.selBtnText}
                          </span>
                        </button>
                        <button type="button" onClick={values.codeAnnoOpen} className={["hbs-workbenchdock-26"].filter(Boolean).join(' ')} style={{
                          "height": "22px",
                          "padding": "0 8px",
                          "borderRadius": "6px",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "5px",
                          "cursor": "pointer",
                          "color": "var(--text-secondary)",
                          "fontSize": "11.5px"
                        } as CSSProperties}>
                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                            <path d="M8 9h8M8 13h5" />
                          </svg>
                          <span>
                            {values.annoBtnText}
                          </span>
                        </button>
                      </div>
                    </>}
                    {Boolean(ln?.annoBadge) && <>
                      <button type="button" onClick={ln?.annoOpen} aria-label={ln?.annoTip as React.AriaAttributes["aria-label"]} style={{
                        "position": "absolute",
                        "left": "2px",
                        "top": "2px",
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
                        {ln?.annoNo}
                      </button>
                    </>}
                    {Boolean(ln?.annoComposeOn) && <>
                      <div style={{
                        "position": "absolute",
                        "zIndex": "9",
                        "left": "34px",
                        "top": "calc(100% + 6px)",
                        "width": "290px",
                        "maxWidth": "calc(100% - 40px)"
                      } as CSSProperties}>
                        <div className="sc-host" data-sc-name="鸿宝书 批注">
                          {slots.Annotation?.({
                            "onToast": values.toastFn,
                            "mode": "compose",
                            "quote": values.fAnnoQuote,
                            "value": values.fAnnoValue,
                            "onInput": values.fAnnoInput,
                            "onSubmit": values.fAnnoOk,
                            "onCancel": values.fAnnoCancelFn
                          })}
                        </div>
                      </div>
                    </>}
                    {Boolean(ln?.annoThreadOn) && <>
                      <div style={{
                        "position": "absolute",
                        "zIndex": "9",
                        "left": "34px",
                        "top": "calc(100% + 6px)",
                        "width": "280px",
                        "maxWidth": "calc(100% - 40px)"
                      } as CSSProperties}>
                        <div className="sc-host" data-sc-name="鸿宝书 批注">
                          {slots.Annotation?.({
                            "onToast": values.toastFn,
                            "mode": "thread",
                            "anno": values.fThreadAnno,
                            "onReply": values.fAnnoReply,
                            "onResolve": values.fAnnoResolve,
                            "onClose": values.fAnnoClose
                          })}
                        </div>
                      </div>
                    </>}
                  </> : null}
                </WorkbenchFileCodeRow>)}
              </div>
            </>}
            {Boolean(values.isMdRender) && <>
              <div className="sc-host" data-sc-name="鸿宝书 块渲染">
                {slots.Blocks?.({
                  "onToast": values.toastFn,
                  "blocks": values.mdBlocks,
                  "onReady": values.mdReady,
                  "onQuote": values.mdQuoteAdd,
                  "annos": values.mdAnnoNos,
                  "annoCompose": values.mdAnnoCompose,
                  "annoThread": values.mdAnnoThread,
                  "onAnnotate": values.mdAnnoAdd,
                  "onBadge": values.mdAnnoBadge,
                  "onAnnoInput": values.fAnnoInput,
                  "onAnnoSubmit": values.fAnnoOk,
                  "onAnnoCancel": values.fAnnoCancelFn,
                  "onAnnoReply": values.fAnnoReply,
                  "onAnnoResolve": values.fAnnoResolve,
                  "onAnnoClose": values.fAnnoClose,
                  "docTitle": values.mdDocTitle,
                  "meta": values.mdMetaText,
                  "width": "none",
                  "pad": "20px 18px 48px",
                  "badgeLeft": "-15px",
                  "font": values.docFontFamily,
                  "zoom": values.docZoom
                })}
              </div>
            </>}
            {Boolean(values.isOfficeState) && renderOffice({ children: <>
              <div data-screen-label="Files office 预览" style={{
                "height": "100%",
                "minHeight": "0",
                "display": "flex",
                "flexDirection": "column"
              } as CSSProperties}>
                {Boolean(values.isSheetState) && <>
                  <div style={{
                    "flex": "none",
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "8px",
                    "height": "30px",
                    "padding": "0 12px",
                    "borderBottom": "1px solid var(--border-subtle)",
                    "fontSize": "11.5px",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    <span style={{
                      "minWidth": "0",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap"
                    } as CSSProperties}>
                      {values.xlsMeta}
                    </span>
                    <div style={{
                      "flex": "1",
                      "minWidth": "4px"
                    } as CSSProperties} />
                    <span style={{
                      "flex": "none",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "color": "var(--text-secondary)"
                    } as CSSProperties}>
                      {values.xlsAddrText}
                    </span>
                  </div>
                  <div onClick={values.xlsClear} style={{
                    "flex": "1",
                    "minHeight": "0",
                    "overflow": "auto"
                  } as CSSProperties}>
                    <div style={{
                      "display": "inline-block",
                      "minWidth": "100%"
                    } as CSSProperties}>
                      <div style={{
                        "display": "flex"
                      } as CSSProperties}>
                        <div style={{
                          "flex": "none",
                          "width": "34px",
                          "height": "26px",
                          "background": "var(--surface-2)",
                          "borderRight": "1px solid var(--border-subtle)",
                          "borderBottom": "1px solid var(--border-subtle)"
                        } as CSSProperties} />
                        {(values.xlsCols ?? []).map((c, index9) => <Fragment key={index9}>
                          <div style={{
                            "flex": "none",
                            "width": c?.w,
                            "height": "26px",
                            "display": "flex",
                            "alignItems": "center",
                            "justifyContent": "center",
                            "background": "var(--surface-2)",
                            "borderRight": "1px solid var(--border-subtle)",
                            "borderBottom": "1px solid var(--border-subtle)",
                            "fontSize": "11px",
                            "color": "var(--text-tertiary)"
                          } as CSSProperties}>
                            {c?.name}
                          </div>
                        </Fragment>)}
                      </div>
                      {(values.xlsGrid ?? []).map((row, index10) => <Fragment key={index10}>
                        <div style={{
                          "display": "flex"
                        } as CSSProperties}>
                          <div style={{
                            "flex": "none",
                            "width": "34px",
                            "height": "26px",
                            "display": "flex",
                            "alignItems": "center",
                            "justifyContent": "center",
                            "background": "var(--surface-2)",
                            "borderRight": "1px solid var(--border-subtle)",
                            "borderBottom": "1px solid var(--border-subtle)",
                            "fontSize": "11px",
                            "color": "var(--text-faint)"
                          } as CSSProperties}>
                            {row?.num}
                          </div>
                          {(row?.cells ?? []).map((cell, index11) => <Fragment key={index11}>
                            <div role="button" tabIndex={0} onClick={cell?.click} style={{
                              "position": "relative",
                              "flex": "none",
                              "width": cell?.w,
                              "height": "26px",
                              "display": "flex",
                              "alignItems": "center",
                              "justifyContent": cell?.justify,
                              "padding": "0 8px",
                              "borderRight": "1px solid var(--border-subtle)",
                              "borderBottom": "1px solid var(--border-subtle)",
                              "background": cell?.bg,
                              "boxShadow": cell?.ring,
                              "fontFamily": cell?.font,
                              "fontSize": "12px",
                              "fontWeight": cell?.weight,
                              "color": "var(--text-primary)",
                              "cursor": "cell",
                              "whiteSpace": "nowrap",
                              "overflow": "hidden",
                              "textOverflow": "ellipsis"
                            } as CSSProperties}>
                              {Boolean(cell?.badge) && <>
                                <button type="button" onClick={cell?.badgeClick} aria-label={cell?.badgeTip as React.AriaAttributes["aria-label"]} style={{
                                  "position": "absolute",
                                  "left": "0",
                                  "top": "0",
                                  "width": "14px",
                                  "height": "14px",
                                  "borderRadius": "0 0 7px 0",
                                  "background": "var(--accent)",
                                  "color": "var(--accent-contrast)",
                                  "fontSize": "9px",
                                  "lineHeight": "14px",
                                  "textAlign": "center",
                                  "fontWeight": "500",
                                  "cursor": "pointer",
                                  "zIndex": "3"
                                } as CSSProperties}>
                                  {cell?.badgeNo}
                                </button>
                              </>}
                              {cell?.text}
                            </div>
                          </Fragment>)}
                        </div>
                      </Fragment>)}
                    </div>
                  </div>
                  {Boolean(values.xlsSelOn) && <>
                    <div data-screen-label="选区浮出工具条" style={{
                      "flex": "none",
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "8px",
                      "height": "30px",
                      "padding": "0 8px",
                      "borderTop": "1px solid var(--border-subtle)",
                      "background": "var(--surface-elevated)"
                    } as CSSProperties}>
                      <span style={{
                        "fontSize": "11.5px",
                        "color": "var(--text-tertiary)"
                      } as CSSProperties}>
                        {values.xlsSelLabel}
                      </span>
                      <div style={{
                        "flex": "1",
                        "minWidth": "4px"
                      } as CSSProperties} />
                      <button type="button" onClick={values.xlsQuote} className={["hbs-workbenchdock-27"].filter(Boolean).join(' ')} style={{
                        "flex": "none",
                        "height": "22px",
                        "padding": "0 9px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "5px",
                        "cursor": "pointer",
                        "background": "var(--accent)",
                        "color": "var(--accent-contrast)",
                        "fontSize": "11.5px",
                        "fontWeight": "500"
                      } as CSSProperties}>
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                          <path d="M9 10h6" />
                          <path d="M12 7v6" />
                        </svg>
                        <span>
                          {uiText("添加到对话")}
                        </span>
                      </button>
                      <button type="button" onClick={values.xlsAnno} className={["hbs-workbenchdock-28"].filter(Boolean).join(' ')} style={{
                        "flex": "none",
                        "height": "22px",
                        "padding": "0 8px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "5px",
                        "cursor": "pointer",
                        "color": "var(--text-secondary)",
                        "fontSize": "11.5px"
                      } as CSSProperties}>
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                          <path d="M8 9h8M8 13h5" />
                        </svg>
                        <span>
                          {values.annoBtnText}
                        </span>
                      </button>
                    </div>
                  </>}
                  {Boolean(values.xlsAnnoOn) && <>
                    <div style={{
                      "flex": "none",
                      "padding": "7px 8px",
                      "borderTop": "1px solid var(--border-subtle)",
                      "background": "var(--surface-1)"
                    } as CSSProperties}>
                      <div className="sc-host" data-sc-name="鸿宝书 批注">
                        {slots.Annotation?.({
                          "onToast": values.toastFn,
                          "mode": "compose",
                          "quote": values.fAnnoQuote,
                          "value": values.fAnnoValue,
                          "onInput": values.fAnnoInput,
                          "onSubmit": values.fAnnoOk,
                          "onCancel": values.fAnnoCancelFn
                        })}
                      </div>
                    </div>
                  </>}
                  {Boolean(values.xlsThreadOn) && <>
                    <div style={{
                      "flex": "none",
                      "padding": "7px 8px",
                      "borderTop": "1px solid var(--border-subtle)",
                      "background": "var(--surface-1)"
                    } as CSSProperties}>
                      <div className="sc-host" data-sc-name="鸿宝书 批注">
                        {slots.Annotation?.({
                          "onToast": values.toastFn,
                          "mode": "thread",
                          "anno": values.fThreadAnno,
                          "onReply": values.fAnnoReply,
                          "onResolve": values.fAnnoResolve,
                          "onClose": values.fAnnoClose
                        })}
                      </div>
                    </div>
                  </>}
                  <div style={{
                    "flex": "none",
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "2px",
                    "height": "30px",
                    "padding": "0 8px",
                    "borderTop": "1px solid var(--border-subtle)"
                  } as CSSProperties}>
                    {(values.xlsSheets ?? []).map((sh, index12) => <Fragment key={index12}>
                      <button type="button" onClick={sh?.click} className={["hbs-workbenchdock-29"].filter(Boolean).join(' ')} style={{
                        "flex": "none",
                        "height": "22px",
                        "padding": "0 9px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "cursor": "pointer",
                        "fontSize": "11.5px",
                        "background": sh?.bg,
                        "color": sh?.color,
                        "fontWeight": sh?.weight
                      } as CSSProperties}>
                        {sh?.name}
                      </button>
                    </Fragment>)}
                    {Boolean(values.xlsAddSheet) && <button type="button" aria-label={uiText("新建 sheet")} onClick={values.xlsAddSheet} className={["hbs-workbenchdock-30"].filter(Boolean).join(' ')} style={{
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
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                        <path d="M5 12h14" />
                        <path d="M12 5v14" />
                      </svg>
                    </button>}
                  </div>
                </>}
                {Boolean(values.isDocxState) && <>
                  <div style={{
                    "flex": "1",
                    "minHeight": "0",
                    "overflow": "auto"
                  } as CSSProperties}>
                    <div className="sc-host" data-sc-name="鸿宝书 块渲染">
                      {slots.Blocks?.({
                        "onToast": values.toastFn,
                        "blocks": values.docxBlocks,
                        "onQuote": values.mdQuoteAdd,
                        "annos": values.mdAnnoNos,
                        "annoCompose": values.mdAnnoCompose,
                        "annoThread": values.mdAnnoThread,
                        "onAnnotate": values.mdAnnoAdd,
                        "onBadge": values.mdAnnoBadge,
                        "onAnnoInput": values.fAnnoInput,
                        "onAnnoSubmit": values.fAnnoOk,
                        "onAnnoCancel": values.fAnnoCancelFn,
                        "onAnnoReply": values.fAnnoReply,
                        "onAnnoResolve": values.fAnnoResolve,
                        "onAnnoClose": values.fAnnoClose,
                        "docTitle": values.docxTitle,
                        "meta": values.docxMeta,
                        "width": "none",
                        "pad": "20px 18px 48px",
                        "badgeLeft": "-15px",
                        "font": values.docFontFamily,
                        "zoom": values.docZoom
                      })}
                    </div>
                  </div>
                </>}
                {Boolean(values.isPptState) && <>
                  <div style={{
                    "flex": "none",
                    "display": "flex",
                    "alignItems": "center",
                    "height": "30px",
                    "padding": "0 12px",
                    "borderBottom": "1px solid var(--border-subtle)",
                    "fontSize": "11.5px",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    {values.pptMeta}
                  </div>
                  <div style={{
                    "flex": "1",
                    "minHeight": "0",
                    "overflow": "auto",
                    "padding": "16px",
                    "display": "flex",
                    "flexDirection": "column",
                    "alignItems": "center",
                    "gap": "12px"
                  } as CSSProperties}>
                    {(values.pptSlides ?? []).map((sl, index13) => <Fragment key={index13}>
                      <button type="button" onClick={sl?.click} className={["hbs-workbenchdock-31"].filter(Boolean).join(' ')} style={{
                        "position": "relative",
                        "width": "100%",
                        "maxWidth": "360px",
                        "aspectRatio": "16 / 9",
                        "background": "var(--surface-1)",
                        "border": "1px solid var(--border-subtle)",
                        "borderRadius": "8px",
                        "display": "flex",
                        "alignItems": "center",
                        "justifyContent": "center",
                        "cursor": "pointer"
                      } as CSSProperties}>
                        <span style={{
                          "position": "absolute",
                          "left": "10px",
                          "top": "8px",
                          "fontSize": "11px",
                          "color": "var(--text-faint)"
                        } as CSSProperties}>
                          {sl?.no}
                        </span>
                        <span style={{
                          "fontSize": "13px",
                          "color": "var(--text-secondary)",
                          "padding": "0 24px",
                          "textAlign": "center"
                        } as CSSProperties}>
                          {sl?.title}
                        </span>
                      </button>
                    </Fragment>)}
                  </div>
                </>}
              </div>
            </> })}
            {Boolean(values.isImageState) && (slots.ImageStage ?? <>
              <div style={{
                "height": "100%",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "padding": "16px"
              } as CSSProperties}>
                <div style={{
                  "width": "100%",
                  "maxWidth": "380px",
                  "background": "var(--surface-1)",
                  "border": "1px solid var(--border-subtle)",
                  "borderRadius": "12px",
                  "padding": "16px",
                  "boxShadow": "var(--shadow)"
                } as CSSProperties}>
                  <div style={{
                    "height": "160px",
                    "borderRadius": "8px",
                    "background": "var(--surface-2)",
                    "display": "flex",
                    "alignItems": "center",
                    "justifyContent": "center"
                  } as CSSProperties}>
                    {slots.ImageContent}
                  </div>
                  <div style={{
                    "marginTop": "14px"
                  } as CSSProperties}>
                    {(values.imageMeta ?? []).map((m, index14) => <Fragment key={index14}>
                      <div style={{
                        "display": "flex",
                        "gap": "10px",
                        "padding": "6px 0",
                        "fontSize": "12px",
                        "borderBottom": "1px solid var(--border-subtle)"
                      } as CSSProperties}>
                        <span style={{
                          "flex": "none",
                          "width": "52px",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          {m?.k}
                        </span>
                        <span style={{
                          "flex": "1",
                          "minWidth": "0",
                          "color": "var(--text-primary)",
                          "overflow": "hidden",
                          "textOverflow": "ellipsis",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {m?.v}
                        </span>
                      </div>
                    </Fragment>)}
                  </div>
                </div>
              </div>
            </>)}
            {slots.MediaContent}
            {slots.StructuredContent}
            {Boolean(values.isBinaryState) && <>
              <div style={{
                "height": "100%",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "padding": "16px"
              } as CSSProperties}>
                <div style={{
                  "width": "100%",
                  "maxWidth": "380px",
                  "background": "var(--surface-1)",
                  "border": "1px solid var(--border-subtle)",
                  "borderRadius": "12px",
                  "padding": "16px",
                  "boxShadow": "var(--shadow)",
                  "display": "flex",
                  "flexDirection": "column",
                  "alignItems": "center",
                  "gap": "10px"
                } as CSSProperties}>
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m7.5 4.27 9 5.15" />
                    <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
                    <path d="m3.3 7 8.7 5 8.7-5" />
                    <path d="M12 22V12" />
                  </svg>
                  <div style={{
                    "fontSize": "13px",
                    "color": "var(--text-primary)"
                  } as CSSProperties}>
                    {uiText("该文件类型无法预览")}
                  </div>
                  <div style={{
                    "fontSize": "11.5px",
                    "color": "var(--text-tertiary)",
                    "textAlign": "center"
                  } as CSSProperties}>
                    {values.binaryMeta}
                  </div>
                  <button type="button" onClick={values.openWithSystem} className={["hbs-workbenchdock-32"].filter(Boolean).join(' ')} style={{
                    "marginTop": "4px",
                    "height": "28px",
                    "padding": "0 12px",
                    "borderRadius": "8px",
                    "display": "flex",
                    "alignItems": "center",
                    "cursor": "pointer",
                    "fontSize": "12px",
                    "color": "var(--text-secondary)",
                    "border": "1px solid var(--border-strong)",
                    "background": "var(--surface-elevated)"
                  } as CSSProperties}>
                    {uiText("用系统默认程序打开")}
                  </button>
                </div>
              </div>
            </>}
            {Boolean(values.isFileEmpty) && <>
              <div data-workbench-file-empty style={{
                "height": "100%",
                "display": "flex",
                "flexDirection": "column",
                "alignItems": "center",
                "justifyContent": "center",
                "gap": "6px",
                "padding": "40px 24px",
                "textAlign": "center"
              } as CSSProperties}>
                {!values.brandLight && !values.brandDark && <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" style={{ marginBottom: 6, flex: 'none' }}><path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" /></svg>}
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
                  "fontSize": "13px",
                  "color": "var(--text-primary)"
                } as CSSProperties}>
                  {values.fileEmptyTitle}
                </div>
                <div style={{
                  "fontSize": "12.5px",
                  "color": "var(--text-tertiary)"
                } as CSSProperties}>
                  {values.fileEmptySub}
                </div>
              </div>
            </>}
          </div>
        </div>
      </>}
    </div>
  </>;
}
