// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 已发附件.dc.html. Baseline SHA-256: 20bd4ff1e4a5c7949f10737ef78ddf7164eb30a03bb2f249857c9cffd4fad7c8. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './SentAttachmentsTemplate.css';
export type SentAttachmentsTemplateValues = {
  "hasImgs"?: boolean;
  "imgs"?: readonly {
    "previewUrl"?: string;
    "crossOrigin"?: 'anonymous';
    "isVideo"?: boolean;
    "videoSrc"?: string;
    "mediaBadge"?: string;
    "name"?: string;
    "indexBadge"?: string | number;
    "draggable"?: boolean;
    "dragStart"?: React.DragEventHandler<HTMLElement>;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "aria"?: boolean | string | number;
    "w"?: string | number;
    "h"?: string | number;
    "hasMore"?: boolean;
    "more"?: React.ReactNode;
  }[];
  "hasChips"?: boolean;
  "chips"?: readonly {
    "cid"?: string | number;
    "isAudio"?: boolean;
    "draggable"?: boolean;
    "dragStart"?: React.DragEventHandler<HTMLElement>;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "tipEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "tipLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "hasFileIco"?: boolean;
    "fpath"?: unknown;
    "noFileIco"?: boolean;
    "accentIco"?: boolean;
    "p1"?: string | number;
    "p2"?: string | number;
    "label"?: React.ReactNode;
    "stem"?: React.ReactNode;
    "ext"?: React.ReactNode;
    "meta"?: React.ReactNode;
  }[];
  "mode"?: unknown;
  "hasChipMore"?: boolean;
  "chipMoreOpen"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "chipMore"?: React.ReactNode;
  "revOpen"?: readonly { "cid": string; "text": string }[];
  "quotes"?: readonly {
    "cid"?: string | number;
    "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "keydown"?: React.KeyboardEventHandler<HTMLElement>;
    "expanded"?: boolean;
    "openSource"?: React.MouseEventHandler<HTMLElement>;
    "disp"?: string | number;
    "text"?: React.ReactNode;
    "hasNote"?: boolean;
    "note"?: string | number;
    "hasFrom"?: boolean;
    "from"?: string | number;
    "hasAtts"?: boolean;
    "atts"?: readonly {
      "aria"?: string;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "isImg"?: boolean;
      "isFile"?: boolean;
    }[];
    "hasAttMore"?: boolean;
    "attMore"?: React.ReactNode;
  }[];
  "prevOn"?: boolean;
  "overlayZIndex"?: number;
  "prevLeft"?: string | number;
  "prevTop"?: string | number;
  "prevName"?: React.ReactNode;
  "prevUrl"?: string;
  "moreOn"?: boolean;
  "moreLeft"?: string | number;
  "moreTop"?: string | number;
  "allChips"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "p1"?: string | number;
    "p2"?: string | number;
    "label"?: React.ReactNode;
  }[];
};
export interface SentAttachmentsTemplateSlots {
  Image?: (props: { index: number; src: string; name?: string; crossOrigin?: 'anonymous' }) => React.ReactNode;
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
  }) => React.ReactNode;
}
export function SentAttachmentsTemplate({
  values,
  slots = {}
}: {
  values: SentAttachmentsTemplateValues;
  slots?: SentAttachmentsTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：缩略图与预览图走 previewUrl / prevUrl 而不是母版的 el / hasEl / noEl 元素绑定；
        母版 V2 里图片 host 的钉评论走引文块、不占芯片（imgAnno），随 G11 落地。 */}
    <div style={{
      "display": "flex",
      "flexDirection": "column",
      "gap": "8px",
      "width": "100%"
    } as CSSProperties}>
      {(Boolean(values.hasImgs) || Boolean(values.hasChips)) && <>
        <div style={{
          "display": "flex",
          "flexWrap": "wrap",
          "alignItems": "center",
          "gap": "7px"
        } as CSSProperties}>
          {Boolean(values.hasImgs) && <>
            <div style={(values.hasChips && (values.imgs?.length ?? 0) > 1) ? {
              "display": "inline-flex",
              "flexWrap": "wrap",
              "alignItems": "center",
              "gap": "5px",
              "padding": "3px 4px",
              "borderRadius": "11px",
              "background": "color-mix(in srgb, var(--surface-2) 62%, transparent)",
              "border": "1px solid var(--border-subtle)"
            } as CSSProperties : {
              "display": "inline-flex",
              "flexWrap": "wrap",
              "alignItems": "center",
              "gap": "6px"
            } as CSSProperties}>
              {(values.imgs ?? []).map((im, index0) => <Fragment key={index0}>
                <button type="button" draggable={im?.draggable} onDragStart={im?.dragStart} onClick={im?.click} aria-label={im?.aria as React.AriaAttributes["aria-label"]} className={["hbs-sentattachments-1"].filter(Boolean).join(' ')} style={{
                  "position": "relative",
                  "display": "flex",
                  "alignItems": "center",
                  "justifyContent": "center",
                  "height": im?.h ?? "76px",
                  "width": im?.w ?? "96px",
                  "padding": "0",
                  "borderRadius": values.hasChips ? "8px" : "9px",
                  "background": "var(--surface-2)",
                  "border": "1px solid var(--border-subtle)",
                  "color": "var(--text-faint)",
                  "cursor": "pointer",
                  "overflow": "hidden",
                  "boxSizing": "border-box"
                } as CSSProperties}>
                  {im?.isVideo ? (
                    <>
                      {im.videoSrc ? (
                        <video
                          src={im.videoSrc}
                          muted
                          playsInline
                          preload="metadata"
                          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', pointerEvents: 'none' }}
                        />
                      ) : (
                        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                          <rect x="3" y="5" width="18" height="14" rx="2" />
                          <polygon points="10 9 15 12 10 15 10 9" fill="currentColor" stroke="none" />
                        </svg>
                      )}
                      {!im?.hasMore && (
                        <span aria-hidden="true" style={{
                          "position": "absolute",
                          "width": "24px",
                          "height": "24px",
                          "borderRadius": "999px",
                          "display": "inline-flex",
                          "alignItems": "center",
                          "justifyContent": "center",
                          "background": "rgba(15, 22, 36, 0.62)",
                          "color": "#FFFFFF",
                          "pointerEvents": "none",
                          "boxShadow": "0 2px 6px rgba(0,0,0,0.22)"
                        } as CSSProperties}>
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
                            <polygon points="7 4 20 12 7 20 7 4" />
                          </svg>
                        </span>
                      )}
                      {Boolean(im?.mediaBadge) && !im?.hasMore && (
                        <span aria-hidden="true" style={{
                          "position": "absolute",
                          "right": "3px",
                          "bottom": "3px",
                          "padding": "0 4px",
                          "height": "14px",
                          "borderRadius": "4px",
                          "background": "rgba(15, 22, 36, 0.68)",
                          "color": "#FFFFFF",
                          "fontSize": "8.5px",
                          "fontWeight": "600",
                          "lineHeight": "14px",
                          "letterSpacing": "0.02em",
                          "pointerEvents": "none"
                        } as CSSProperties}>
                          {im.mediaBadge}
                        </span>
                      )}
                    </>
                  ) : im?.previewUrl ? slots.Image?.({ index: index0, src: im.previewUrl, name: im.name, crossOrigin: im.crossOrigin }) ?? <img src={im.previewUrl} crossOrigin={im.crossOrigin} decoding="async" alt={im.name ?? ''} draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} /> : <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                    <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                  </svg>}
                  {im?.indexBadge !== undefined && !im?.hasMore && (
                    <span aria-hidden="true" style={{
                      "position": "absolute",
                      "left": "3px",
                      "top": "3px",
                      "minWidth": "14px",
                      "height": "14px",
                      "padding": "0 3.5px",
                      "borderRadius": "5px",
                      "background": "color-mix(in srgb, var(--surface-elevated) 86%, transparent)",
                      "backdropFilter": "blur(4px)",
                      "color": "var(--text-secondary)",
                      "fontSize": "9.5px",
                      "fontWeight": "600",
                      "lineHeight": "14px",
                      "textAlign": "center",
                      "fontVariantNumeric": "tabular-nums",
                      "pointerEvents": "none",
                      "boxShadow": "0 1px 2px rgba(0,0,0,0.08)"
                    } as CSSProperties}>
                      {im.indexBadge}
                    </span>
                  )}
                  {Boolean(im?.hasMore) && <>
                    <span style={{
                      "position": "absolute",
                      "inset": "0",
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "background": "rgba(20,28,45,0.55)",
                      "color": "#FFFFFF",
                      "fontSize": values.hasChips ? "12px" : "14px",
                      "fontWeight": "600"
                    } as CSSProperties}>
                      {im?.more}
                    </span>
                  </>}
                </button>
              </Fragment>)}
            </div>
          </>}
          {Boolean(values.hasChips) && <>
            {(values.chips ?? []).map((cp, index1) => {
              const metaId = cp?.meta ? `hbs-sent-chip-meta-${String(cp?.cid ?? index1)}` : undefined;
              return <Fragment key={index1}>
                <div data-hbs-cap={cp?.cid} draggable={cp?.draggable} onDragStart={cp?.dragStart} onClick={cp?.click} onMouseEnter={cp?.tipEnter} onMouseLeave={cp?.tipLeave} className={["hbs-sentattachments-2"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "display": "inline-flex",
                  "alignItems": "center",
                  "gap": "7px",
                  "height": "46px",
                  "minWidth": "112px",
                  "maxWidth": "188px",
                  "padding": "0 9px 0 7px",
                  "borderRadius": "9px",
                  "cursor": "pointer",
                  "background": "var(--surface-2)",
                  "border": "1px solid var(--border-subtle)",
                  "boxSizing": "border-box"
                } as CSSProperties}>
                  <div className="sc-host" data-sc-name="鸿宝书 文件图标" style={{
                    "flex": "none",
                    "width": "28px",
                    "height": "28px",
                    "borderRadius": "7px",
                    "background": cp?.accentIco
                      ? "color-mix(in srgb, var(--accent-soft, var(--surface-2)) 65%, var(--surface-elevated))"
                      : "color-mix(in srgb, var(--surface-elevated) 84%, var(--surface-2))",
                    "border": cp?.accentIco
                      ? "1px solid color-mix(in srgb, var(--accent) 28%, var(--border-subtle))"
                      : "1px solid var(--border-subtle)",
                    "color": cp?.accentIco ? "var(--accent)" : "var(--text-secondary)",
                    "display": "inline-flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "boxSizing": "border-box"
                  } as CSSProperties}>
                    {Boolean(cp?.hasFileIco) && slots.FileIcon?.({
                      "kind": "file",
                      "path": cp?.fpath,
                      "size": "15",
                      "mode": values.mode
                    })}
                    {Boolean(cp?.noFileIco) && (
                      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none"
                      } as CSSProperties}>
                        <path d={cp?.p1 as React.ComponentProps<"path">["d"]} />
                        <path d={cp?.p2 as React.ComponentProps<"path">["d"]} />
                      </svg>
                    )}
                  </div>
                  <div style={{
                    "flex": "1",
                    "minWidth": "0",
                    "display": "flex",
                    "flexDirection": "column",
                    "justifyContent": "center",
                    "gap": "1.5px"
                  } as CSSProperties}>
                    <button
                      type="button"
                      aria-describedby={metaId}
                      onClick={(event) => { event.stopPropagation(); cp?.click?.(event) }}
                      className="hbs-sentattachments-2-btn"
                      style={{
                        "border": "none",
                        "background": "transparent",
                        "padding": "0",
                        "margin": "0",
                        "textAlign": "left",
                        "cursor": "pointer",
                        "display": "inline-flex",
                        "alignItems": "baseline",
                        "minWidth": "0",
                        "fontFamily": "inherit",
                        "fontSize": "12px",
                        "fontWeight": "500",
                        "lineHeight": "1.25",
                        "color": "var(--text-primary)",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}
                    >
                      <span style={{
                        "minInlineSize": "0",
                        "overflow": "hidden",
                        "textOverflow": "ellipsis"
                      } as CSSProperties}>
                        {cp?.stem ?? cp?.label}
                      </span>
                      {Boolean(cp?.ext) && (
                        <span style={{
                          "flex": "none",
                          "color": "var(--text-secondary)"
                        } as CSSProperties}>
                          {cp?.ext}
                        </span>
                      )}
                    </button>
                    {Boolean(cp?.meta) && (
                      <span id={metaId} style={{
                        "fontSize": "10.5px",
                        "lineHeight": "1.2",
                        "color": "var(--text-faint)",
                        "fontVariantNumeric": "tabular-nums",
                        "whiteSpace": "nowrap",
                        "overflow": "hidden",
                        "textOverflow": "ellipsis"
                      } as CSSProperties}>
                        {cp?.meta}
                      </span>
                    )}
                  </div>
                </div>
              </Fragment>;
            })}
            {Boolean(values.hasChipMore) && <>
              <button type="button" onClick={values.chipMoreOpen} className={["hbs-sentattachments-3"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "display": "inline-flex",
                "alignItems": "center",
                "justifyContent": "center",
                "height": "46px",
                "minWidth": "38px",
                "padding": "0 10px",
                "borderRadius": "9px",
                "cursor": "pointer",
                "background": "var(--surface-2)",
                "border": "1px solid var(--border-subtle)",
                "fontSize": "12px",
                "fontWeight": "500",
                "color": "var(--text-secondary)",
                "boxSizing": "border-box"
              } as CSSProperties}>
                {values.chipMore}
              </button>
            </>}
          </>}
        </div>
      </>}
      {/* W18 改动说明：点芯片就地展开模型收到的原文（只读），再点一下收起 */}
      {(values.revOpen ?? []).map((rv) => <div key={rv.cid} data-hbs-cap={rv.cid} style={{
        "padding": "8px 10px",
        "borderRadius": "8px",
        "background": "var(--code-bg)",
        "fontSize": "12px",
        "lineHeight": "1.7",
        "color": "var(--text-secondary)",
        "whiteSpace": "pre-wrap",
        "overflowWrap": "anywhere",
        "userSelect": "text"
      } as CSSProperties}>
        {rv.text}
      </div>)}
      {(values.quotes ?? []).map((q, index2) => <Fragment key={index2}>
        <div data-hbs-cap={q?.cid} role={q?.toggle ? 'button' : undefined} tabIndex={q?.toggle ? 0 : undefined} aria-expanded={q?.toggle ? q?.expanded : undefined} onClick={q?.toggle} onKeyDown={q?.keydown} style={{
          "paddingLeft": "10px",
          "borderLeft": "2px solid var(--border-strong)",
          "cursor": "pointer"
        } as CSSProperties}>
          <div style={{
            "fontSize": "12.5px",
            "lineHeight": "1.65",
            "color": "var(--text-tertiary)",
            "textWrap": "pretty",
            "whiteSpace": "pre-wrap",
            "display": q?.disp,
            "WebkitLineClamp": "2",
            "WebkitBoxOrient": "vertical",
            "overflow": "hidden"
          } as CSSProperties}>
            {q?.text}
          </div>
          {Boolean(q?.hasNote) && <>
            <div style={{
              "fontSize": "11.5px",
              "lineHeight": "1.55",
              "whiteSpace": "pre-wrap",
              "color": "var(--text-faint)",
              "marginTop": "3px"
            } as CSSProperties}>
              {uiText("注：") + (q?.note ?? '')}
            </div>
          </>}
          {Boolean(q?.hasFrom) && <>
            {q?.openSource ? <button type="button" onClick={q.openSource} style={{
              "fontSize": "11px",
              "color": "var(--text-faint)",
              "marginTop": "3px",
              "textAlign": "right",
              "display": "block",
              "width": "100%",
              "cursor": "pointer"
            } as CSSProperties}>
              {uiText("来自 ") + (q?.from ?? '')}
            </button> : <span style={{ fontSize: '11px', color: 'var(--text-faint)', marginTop: '3px', textAlign: 'right', display: 'block', width: '100%' }}>{uiText("来自 ") + (q?.from ?? '')}</span>}
          </>}
          {Boolean(q?.hasAtts) && <>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "5px",
              "marginTop": "4px"
            } as CSSProperties}>
              {(q?.atts ?? []).map((qa, index9) => <Fragment key={index9}>
                <span role="button" aria-label={qa?.aria} onClick={qa?.click} className={["hbs-sentattachments-qa"].filter(Boolean).join(' ')} style={{
                  "display": "flex",
                  "alignItems": "center",
                  "justifyContent": "center",
                  "width": "18px",
                  "height": "18px",
                  "borderRadius": "4px",
                  "background": "var(--surface-2)",
                  "color": "var(--text-faint)",
                  "cursor": "pointer"
                } as CSSProperties}>
                  {Boolean(qa?.isImg) && <>
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                      <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                    </svg>
                  </>}
                  {Boolean(qa?.isFile) && <>
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
                      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
                    </svg>
                  </>}
                </span>
              </Fragment>)}
              {Boolean(q?.hasAttMore) && <>
                <span style={{
                  "fontSize": "10.5px",
                  "color": "var(--text-faint)"
                } as CSSProperties}>
                  {q?.attMore}
                </span>
              </>}
            </div>
          </>}
        </div>
      </Fragment>)}
      {Boolean(values.prevOn) && <>
        <div data-screen-label="已发图片预览" style={{
          "position": "fixed",
          "left": values.prevLeft,
          "top": values.prevTop,
          "width": "240px",
          "padding": "6px",
          "background": "var(--surface-elevated)",
          "border": "1px solid var(--border-subtle)",
          "borderRadius": "10px",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": values.overlayZIndex ?? 120
        } as CSSProperties}>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "width": "100%",
            "height": "171px",
            "borderRadius": "6px",
            "background": "var(--surface-2)",
            "color": "var(--text-faint)",
            "overflow": "hidden"
          } as CSSProperties}>
            {values.prevUrl ? <img src={values.prevUrl} decoding="async" alt={typeof values.prevName === 'string' ? values.prevName : ''} draggable={false} style={{ width: '100%', height: '171px', objectFit: 'contain', display: 'block' }} /> : <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
              <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
            </svg>}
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
      {Boolean(values.moreOn) && <>
        <div data-screen-label="已发附件全列表" style={{
          "position": "fixed",
          "left": values.moreLeft,
          "top": values.moreTop,
          "width": "280px",
          "maxHeight": "calc(100vh - 16px)",
          "overflowY": "auto",
          "padding": "6px",
          "background": "var(--surface-elevated)",
          "border": "1px solid var(--border-subtle)",
          "borderRadius": "11px",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": values.overlayZIndex ?? 120
        } as CSSProperties}>
          {(values.allChips ?? []).map((ac, index3) => <Fragment key={index3}>
            <button type="button" onClick={ac?.click} className={["hbs-sentattachments-4"].filter(Boolean).join(' ')} style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "7px",
              "width": "100%",
              "height": "28px",
              "padding": "0 8px",
              "borderRadius": "7px",
              "cursor": "pointer"
            } as CSSProperties}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d={ac?.p1 as React.ComponentProps<"path">["d"]} />
                <path d={ac?.p2 as React.ComponentProps<"path">["d"]} />
              </svg>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "textAlign": "left",
                "fontSize": "12px",
                "color": "var(--text-primary)",
                "whiteSpace": "nowrap",
                "overflow": "hidden",
                "textOverflow": "ellipsis"
              } as CSSProperties}>
                {ac?.label}
              </span>
            </button>
          </Fragment>)}
        </div>
      </>}
    </div>
  </>;
}
