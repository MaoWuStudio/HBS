// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 产出物卡.dc.html. Baseline SHA-256: 15cc6232d3ee368cd7566452152424fbd4e0caee6d5eb83ff7f2677e8e2bbc4d. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ArtifactsTemplate.css';
export type ArtifactsTemplateValues = {
  "cards"?: readonly {
    "path"?: string | number;
    "aria"?: boolean | string | number;
    "badge"?: React.ReactNode;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "context"?: React.EventHandler<React.MouseEvent<HTMLElement>>;
    "keydown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bd"?: string | number;
    "shadow"?: string | number;
    "isText"?: boolean;
    "lines"?: readonly {
      "t"?: React.ReactNode;
    }[];
    "isImage"?: boolean;
    "previewUrl"?: string;
    "previewError"?: React.EventHandler<React.SyntheticEvent<HTMLImageElement>>;
    "isWeb"?: boolean;
    "isFile"?: boolean;
    "notWeb"?: boolean;
    "name"?: React.ReactNode;
    "meta"?: React.ReactNode;
    "moreOn"?: boolean;
    "more"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "mode"?: unknown;
  "plusOn"?: boolean;
  "plusExpanded"?: boolean;
  "plusClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "plusAria"?: boolean | string | number;
  "plusLabel"?: React.ReactNode;
  "allOn"?: boolean;
  "allLeft"?: string | number;
  "allTop"?: string | number;
  "allItems"?: readonly {
    "notWeb"?: boolean;
    "path"?: unknown;
    "open"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "isWeb"?: boolean;
    "name"?: React.ReactNode;
    "meta"?: React.ReactNode;
  }[];
};
export interface ArtifactsTemplateSlots {
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
  }) => React.ReactNode;
  FileLink?: (props: {
    "path"?: unknown;
    "size"?: unknown;
    "color"?: unknown;
    "mode"?: unknown;
    "onOpen"?: unknown;
  }) => React.ReactNode;
}
function resolveArtifactBadge(card: NonNullable<ArtifactsTemplateValues['cards']>[number] | undefined): React.ReactNode {
  if (card?.badge !== undefined && card.badge !== null && card.badge !== '') return card.badge;
  if (card?.isWeb) return 'WEB';
  const raw = String(card?.path ?? (typeof card?.name === 'string' ? card.name : '')).split(/[?#]/u)[0]?.replace(/[\\/]+$/u, '') ?? '';
  const base = raw.split(/[\\/]/u).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toUpperCase() : '';
  if (/^[A-Z0-9]{1,6}$/u.test(ext)) return ext;
  if (card?.isText) return 'MD';
  if (card?.isImage) return 'IMG';
  return 'FILE';
}
export function ArtifactsTemplate({
  values,
  slots = {}
}: {
  values: ArtifactsTemplateValues;
  slots?: ArtifactsTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const plusExpanded = Boolean(values.plusExpanded ?? values.allOn);
  return <>
    <div style={{
      "display": "flex",
      "flexWrap": "nowrap",
      "alignItems": "stretch",
      "gap": "8px",
      "width": "100%",
      "minWidth": "0"
    } as CSSProperties}>
      {(values.cards ?? []).map((cd, index0) => {
        const hasVisualTop = Boolean(cd?.isImage);
        return <Fragment key={index0}>
        <div data-hbs-file={cd?.path} role="button" tabIndex={0} aria-label={cd?.aria as React.AriaAttributes["aria-label"]} onClick={cd?.click} onContextMenu={cd?.context} onKeyDown={cd?.keydown} onMouseEnter={cd?.enter} onMouseLeave={cd?.leave} className="hbs-artifacts-card" style={{
          "position": "relative",
          "flex": "none",
          "display": "flex",
          "flexDirection": "column",
          "justifyContent": hasVisualTop ? "flex-start" : "space-between",
          "width": "132px",
          "height": "116px",
          "padding": hasVisualTop ? "0" : "10px 10px 9px",
          "boxSizing": "border-box",
          "borderRadius": "10px",
          "background": "var(--surface-1)",
          "border": "1px solid " + (cd?.bd || "var(--border-subtle)"),
          "boxShadow": cd?.shadow,
          "cursor": "pointer",
          "overflow": "hidden",
          "transition": "border-color 120ms ease,box-shadow 120ms ease"
        } as CSSProperties}>
          {hasVisualTop ? <>
            <div style={{
              "position": "relative",
              "flex": "none",
              "height": "66px",
              "background": "var(--surface-2)",
              "overflow": "hidden"
            } as CSSProperties}>
              <div style={{
                "position": "absolute",
                "inset": "0",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "color": "var(--text-faint)"
              } as CSSProperties}>
                 {cd?.previewUrl ? <img src={cd.previewUrl} alt="" onError={cd.previewError} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} /> : <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                </svg>}
              </div>
            </div>
            <div style={{
              "flex": "1",
              "minWidth": "0",
              "minHeight": "0",
              "display": "flex",
              "flexDirection": "column",
              "justifyContent": "center",
              "gap": "1px",
              "padding": "5px 9px 6px",
              "borderTop": "1px solid var(--border-subtle)"
            } as CSSProperties}>
              <span style={{
                "minWidth": "0",
                "fontSize": "11.5px",
                "lineHeight": "1.3",
                "color": "var(--text-primary)",
                "whiteSpace": "nowrap",
                "overflow": "hidden",
                "textOverflow": "ellipsis"
              } as CSSProperties}>
                {cd?.name}
              </span>
              {Boolean(cd?.meta) && <span style={{
                "minWidth": "0",
                "fontSize": "10.5px",
                "lineHeight": "1.25",
                "color": "var(--text-faint)",
                "whiteSpace": "nowrap",
                "overflow": "hidden",
                "textOverflow": "ellipsis"
              } as CSSProperties}>
                {cd?.meta}
              </span>}
            </div>
          </> : <>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "minWidth": "0",
              "minHeight": "20px",
              "paddingRight": cd?.moreOn ? "22px" : "0"
            } as CSSProperties}>
              <span style={{
                "display": "inline-flex",
                "alignItems": "center",
                "gap": "3.5px",
                "height": "19px",
                "maxWidth": "100%",
                "padding": "0 5.5px",
                "borderRadius": "5px",
                "border": "1px solid var(--border-subtle)",
                "background": "var(--surface-2)",
                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                "fontSize": "9.5px",
                "fontWeight": "600",
                "letterSpacing": "0.02em",
                "lineHeight": "1",
                "color": "var(--text-tertiary)",
                "whiteSpace": "nowrap",
                "overflow": "hidden",
                "textOverflow": "ellipsis"
              } as CSSProperties}>
                {Boolean(cd?.isWeb) && <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <circle cx="12" cy="12" r="9" />
                  <path d="M3 12h18" />
                  <path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18" />
                </svg>}
                {resolveArtifactBadge(cd)}
              </span>
            </div>
            <div style={{
              "minWidth": "0",
              "display": "flex",
              "flexDirection": "column",
              "gap": "3px"
            } as CSSProperties}>
              <span style={{
                "minWidth": "0",
                "fontSize": "12px",
                "lineHeight": "1.35",
                "color": "var(--text-primary)",
                "display": "-webkit-box",
                "WebkitBoxOrient": "vertical",
                "WebkitLineClamp": 2,
                "overflow": "hidden",
                "overflowWrap": "anywhere"
              } as CSSProperties}>
                {cd?.name}
              </span>
              {Boolean(cd?.meta) && <span style={{
                "minWidth": "0",
                "fontSize": "10.5px",
                "lineHeight": "1.3",
                "color": "var(--text-faint)",
                "whiteSpace": "nowrap",
                "overflow": "hidden",
                "textOverflow": "ellipsis"
              } as CSSProperties}>
                {cd?.meta}
              </span>}
            </div>
          </>}
          {Boolean(cd?.moreOn) && <>
            <button type="button" onClick={cd?.more} aria-label={uiText("更多文件操作")} className={["hbs-artifacts-1"].filter(Boolean).join(' ')} style={{
              "position": "absolute",
              "top": hasVisualTop ? "6px" : "9px",
              "right": hasVisualTop ? "6px" : "8px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "width": "20px",
              "height": "20px",
              "borderRadius": "6px",
              "cursor": "pointer",
              "background": "var(--surface-elevated)",
              "border": "1px solid var(--border-subtle)",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <circle cx="5" cy="12" r="1" />
                <circle cx="12" cy="12" r="1" />
                <circle cx="19" cy="12" r="1" />
              </svg>
            </button>
          </>}
        </div>
      </Fragment>;})}
      {Boolean(values.plusOn) && <>
        <button type="button" data-hbs-artifacts-more="" onClick={values.plusClick} aria-label={values.plusAria as React.AriaAttributes["aria-label"]} aria-haspopup="dialog" aria-expanded={plusExpanded} className={["hbs-artifacts-2"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "display": "flex",
          "flexDirection": "column",
          "alignItems": "center",
          "justifyContent": "center",
          "gap": "6px",
          "width": "132px",
          "height": "116px",
          "padding": "0 10px",
          "boxSizing": "border-box",
          "borderRadius": "10px",
          "background": plusExpanded ? "var(--hover)" : "transparent",
          "border": "1px dashed var(--border-strong)",
          "cursor": "pointer",
          "fontSize": "11.5px",
          "lineHeight": "1.35",
          "color": plusExpanded ? "var(--text-primary)" : "var(--text-tertiary)",
          "textAlign": "center",
          "transition": "background-color 120ms ease,color 120ms ease,border-color 120ms ease"
        } as CSSProperties}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="M8 6h13" />
            <path d="M8 12h13" />
            <path d="M8 18h13" />
            <path d="M3 6h.01" />
            <path d="M3 12h.01" />
            <path d="M3 18h.01" />
          </svg>
          <span style={{
            "maxWidth": "100%",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {values.plusLabel}
          </span>
        </button>
      </>}
      {Boolean(values.allOn) && <>
        <div role="dialog" aria-label={values.plusAria as React.AriaAttributes["aria-label"]} data-screen-label="产出物全列表" style={{
          "position": "fixed",
          "left": values.allLeft,
          "top": values.allTop,
          "width": "300px",
          "maxHeight": "calc(100vh - 16px)",
          "overflowY": "auto",
          "padding": "6px",
          "background": "var(--surface-elevated)",
          "border": "1px solid var(--border-subtle)",
          "borderRadius": "11px",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": "120"
        } as CSSProperties}>
          {(values.allItems ?? []).map((ai, index2) => <Fragment key={index2}>
            <div onClick={(event) => {
              if (event.defaultPrevented) return
              if (event.target instanceof Element && event.target.closest('button, a')) return
              ai?.open?.(event)
            }} className={["hbs-artifacts-3"].filter(Boolean).join(' ')} style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "8px",
              "minHeight": "30px",
              "padding": "0 6px",
              "borderRadius": "7px",
              "cursor": ai?.open ? "pointer" : undefined
            } as CSSProperties}>
              {Boolean(ai?.notWeb) && <>
                <div className="sc-host" data-sc-name="鸿宝书 文件链接">
                  {slots.FileLink?.({
                    "path": ai?.path,
                    "size": "11",
                    "color": "var(--text-secondary)",
                    "mode": values.mode,
                    "onOpen": ai?.open
                  })}
                </div>
              </>}
              {Boolean(ai?.isWeb) && <>
                <button type="button" onClick={ai?.open} className={["hbs-artifacts-4"].filter(Boolean).join(' ')} style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "5px",
                  "minWidth": "0",
                  "maxWidth": "60%",
                  "padding": "1.5px 6px",
                  "borderRadius": "5px",
                  "background": "var(--code-bg)",
                  "cursor": "pointer"
                } as CSSProperties}>
                  <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <circle cx="12" cy="12" r="9" />
                    <path d="M3 12h18" />
                    <path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18" />
                  </svg>
                  <span style={{
                    "minWidth": "0",
                    "fontSize": "11.5px",
                    "color": "var(--text-secondary)",
                    "whiteSpace": "nowrap",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis"
                  } as CSSProperties}>
                    {ai?.name}
                  </span>
                </button>
              </>}
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "textAlign": "right",
                "fontSize": "11px",
                "color": "var(--text-faint)",
                "whiteSpace": "nowrap",
                "overflow": "hidden",
                "textOverflow": "ellipsis"
              } as CSSProperties}>
                {ai?.meta}
              </span>
            </div>
          </Fragment>)}
        </div>
      </>}
    </div>
  </>;
}
