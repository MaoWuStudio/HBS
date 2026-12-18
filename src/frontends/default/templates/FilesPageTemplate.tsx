// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText';
import brandInverse from '@/assets/brand/hongbaoshu-mark-inverse.png'
import brandStandard from '@/assets/brand/hongbaoshu-mark.png'
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './FilesPageTemplate.css';
export type FilesPageTemplateValues = {
  "showFolderIcon"?: boolean;
  "crumbPath"?: unknown;
  "fileIconMode"?: unknown;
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
  "fileAnnoCtaOn"?: boolean;
  "fileAnnoCtaLabel"?: boolean | string | number;
  "fileAnnoSend"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "fileAnnoCtaText"?: React.ReactNode;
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
  "fileGoDiff"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "pfAdd"?: React.ReactNode;
  "pfDel"?: React.ReactNode;
  "fileCopyOn"?: boolean;
  "tipFileCopy"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "copyFileContent"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "fileCtxOn"?: boolean;
  "addFileToCtx"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "openExternal"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "toolBtnDisplay"?: string | number;
  "moreFileActions"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "filesDocScroll"?: string | number;
  "isCodeState"?: boolean;
  "metaIndent"?: string | number;
  "fileMetaText"?: React.ReactNode;
  /* 与母版的出入（2026-09-16，母版待跟）：代码 / 变更正文行的几何与折行交给这一组值。
     母版在停靠面板和两张全页里各写了一套字号行距（11/12/1.6 对 11.5/12.5/1.65），同一个文件在两态下
     每行差 1.5px；行号槽还一边是 34+8、一边是 40 + 一个失效的四值简写。现在统一成一套，并补上
     「自动换行」开关：关掉时整行按 max-content 撑开走横向滚动，行号槽 sticky 钉在左边（PROMPT-W6轮）。 */
  "codeRowMin"?: string | number;
  "codeWhite"?: CSSProperties["whiteSpace"];
  "codeBreak"?: CSSProperties["overflowWrap"];
  "gutterStick"?: CSSProperties["position"];
  "gutterBg"?: string | number;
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
  "gutterWidth"?: string | number;
  "gutterPad"?: string | number;
  "codeIndentPad"?: string | number;
  "bubbleTop"?: string | number;
  "bubbleBottom"?: string | number;
  "selBarLabel"?: string | number;
  "wideCode"?: boolean;
  "addSelToCtx"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "selBtnText"?: React.ReactNode;
  "codeAnnoOpen"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "annoBtnText"?: React.ReactNode;
  "askSelToAI"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "toastFn"?: unknown;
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
  "docEditW"?: unknown;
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
};
export interface FilesPageTemplateSlots {
  MediaContent?: React.ReactNode;
  StructuredContent?: React.ReactNode;
  OfficePreview?: (props: { children: React.ReactNode }) => React.ReactNode;
  ImageStage?: React.ReactNode;
  ImageContent?: React.ReactNode;
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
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
    "font"?: unknown;
    "zoom"?: unknown;
  }) => React.ReactNode;
}
export function FilesPageTemplate({
  values,
  slots = {}
}: {
  values: FilesPageTemplateValues;
  slots?: FilesPageTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const renderOffice = slots.OfficePreview ?? ((props: { children: React.ReactNode }) => props.children);
  return <>
    {/* 与母版的出入（2026-09-16，母版待跟）：这张全页不再自带顶栏。母版里 Files 全页与停靠面板各有一条文件行，
        控件集合 / 顺序 / 字号 / 间距都不同，切换形态时整行会拖；现在两边共用 `WorkbenchPanelFileRow`，由宿主挂在正文之上（PROMPT-W5轮）。
        只给那条顶栏用的值（面包屑 / 各颗钮）还留在本文件的值类型里：母版那边这条行还在，删了下一次重抄对不上。 */}
    <div data-hbs-docscroll={values.filesDocScroll} style={{
      "flex": "1",
      "minHeight": "0",
      "overflowY": "auto"
    } as CSSProperties}>
      {Boolean(values.isCodeState) && <>
        <div data-screen-label="Files 代码预览" style={{
          "minWidth": values.codeRowMin,
          "paddingBottom": "48px",
          "background": "var(--surface-1)"
        } as CSSProperties}>
          {/* 与母版的出入（2026-09-16，母版待跟）：代码预览顶上那条「N 行 · 编码 · 大小」元信息行删掉。
              停靠面板的正文没有这一条，放大态多出来的这 30px 让第一行代码的位置在两态之间跳（PROMPT-W5轮）。 */}
          <div>
            {(values.codeLines ?? []).map((ln, index1) => <Fragment key={index1}>
              <div data-file-line={typeof ln?.num === "number" ? ln.num : undefined} data-code-num={ln?.num} style={{
                "position": "relative"
              } as CSSProperties}>
                {Boolean(ln?.fold) && <>
                  <button type="button" onClick={ln?.click} className={["hbs-filespage-9"].filter(Boolean).join(' ')} style={{
                    "display": "flex",
                    "alignItems": "center",
                    "width": "100%",
                    "height": "24px",
                    "paddingLeft": values.metaIndent,
                    "paddingRight": "16px",
                    "textAlign": "left",
                    "fontSize": "11.5px",
                    "color": "var(--text-faint)",
                    "cursor": "pointer"
                  } as CSSProperties}>
                    {ln?.text}
                  </button>
                </>}
                {Boolean(ln?.code) && <>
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
                      "width": values.gutterWidth,
                      "paddingRight": values.gutterPad,
                      "textAlign": "right",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "fontSize": "11.5px",
                      "lineHeight": "1.65",
                      "color": ln?.numColor,
                      "userSelect": "none"
                    } as CSSProperties}>
                      {ln?.num}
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
                        {(ln?.tokens ?? []).map((t, index2) => <Fragment key={index2}>
                          <span style={{
                            "color": t?.c
                          } as CSSProperties}>
                            {t?.s}
                          </span>
                        </Fragment>)}
                      </div>
                    </div>
                  </div>
                </>}
                {Boolean(ln?.bubble) && <>
                  <div data-screen-label="选区浮出工具条" style={{
                    "position": "absolute",
                    "zIndex": "6",
                    "left": values.metaIndent,
                    "top": values.bubbleTop,
                    "bottom": values.bubbleBottom,
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "9px",
                    "height": "30px",
                    "padding": "0 8px",
                    "borderRadius": "8px",
                    "background": "var(--surface-elevated)",
                    "border": "1px solid var(--border-subtle)",
                    "boxShadow": "var(--shadow)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    <span style={{
                      "fontSize": "11.5px",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      {uiText("已选 ") + (values.selBarLabel ?? '')}
                    </span>
                    {Boolean(values.wideCode) && <>
                      <span style={{
                        "width": "1px",
                        "height": "16px",
                        "background": "var(--border-subtle)"
                      } as CSSProperties} />
                    </>}
                    <button type="button" onClick={values.addSelToCtx} className={["hbs-filespage-10"].filter(Boolean).join(' ')} style={{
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
                    <button type="button" onClick={values.codeAnnoOpen} className={["hbs-filespage-11"].filter(Boolean).join(' ')} style={{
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
                    {Boolean(values.wideCode) && <>
                      <button type="button" onClick={values.askSelToAI} className={["hbs-filespage-12"].filter(Boolean).join(' ')} style={{
                        "height": "22px",
                        "padding": "0 7px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "cursor": "pointer",
                        "color": "var(--text-secondary)",
                        "fontSize": "11.5px"
                      } as CSSProperties}>
                        {uiText("向 AI 提问")}
                      </button>
                    </>}
                  </div>
                </>}
                {Boolean(ln?.annoBadge) && <>
                  <button type="button" onClick={ln?.annoOpen} aria-label={ln?.annoTip as React.AriaAttributes["aria-label"]} style={{
                    "position": "absolute",
                    "left": "3px",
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
                    "left": values.metaIndent,
                    "top": "calc(100% + 6px)",
                    "width": "340px",
                    "maxWidth": "calc(100% - 60px)"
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
                    "left": values.metaIndent,
                    "top": "calc(100% + 6px)",
                    "width": "320px",
                    "maxWidth": "calc(100% - 60px)"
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
              </div>
            </Fragment>)}
          </div>
        </div>
      </>}
      {Boolean(values.isMdRender) && <>
        <div data-screen-label="Files Markdown 预览">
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
              "width": values.docEditW,
              "pad": "36px 40px 80px",
              "font": values.docFontFamily,
              "zoom": values.docZoom
            })}
          </div>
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
                  {(values.xlsCols ?? []).map((c, index3) => <Fragment key={index3}>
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
                {(values.xlsGrid ?? []).map((row, index4) => <Fragment key={index4}>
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
                    {(row?.cells ?? []).map((cell, index5) => <Fragment key={index5}>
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
                <button type="button" onClick={values.xlsQuote} className={["hbs-filespage-13"].filter(Boolean).join(' ')} style={{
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
                <button type="button" onClick={values.xlsAnno} className={["hbs-filespage-14"].filter(Boolean).join(' ')} style={{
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
              {(values.xlsSheets ?? []).map((sh, index6) => <Fragment key={index6}>
                <button type="button" onClick={sh?.click} className={["hbs-filespage-15"].filter(Boolean).join(' ')} style={{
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
              {Boolean(values.xlsAddSheet) && <button type="button" aria-label={uiText("新建 sheet")} onClick={values.xlsAddSheet} className={["hbs-filespage-16"].filter(Boolean).join(' ')} style={{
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
                  "width": values.docEditW,
                  "pad": "36px 40px 80px",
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
              {(values.pptSlides ?? []).map((sl, index7) => <Fragment key={index7}>
                <button type="button" onClick={sl?.click} className={["hbs-filespage-17"].filter(Boolean).join(' ')} style={{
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
        <div data-screen-label="Files 图片预览" style={{
          "height": "100%",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "padding": "24px"
        } as CSSProperties}>
          <div style={{
            "width": "380px",
            "background": "var(--surface-1)",
            "border": "1px solid var(--border-subtle)",
            "borderRadius": "12px",
            "padding": "20px",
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
              {(values.imageMeta ?? []).map((m, index8) => <Fragment key={index8}>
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
        <div data-screen-label="Files 二进制" style={{
          "height": "100%",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "padding": "24px"
        } as CSSProperties}>
          <div style={{
            "width": "380px",
            "background": "var(--surface-1)",
            "border": "1px solid var(--border-subtle)",
            "borderRadius": "12px",
            "padding": "20px",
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
            <button type="button" onClick={values.openWithSystem} className={["hbs-filespage-18"].filter(Boolean).join(' ')} style={{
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
        <div data-screen-label="Files 空态" style={{
          "height": "100%",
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
  </>;
}
