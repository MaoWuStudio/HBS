// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, useMemo, useRef, useState, type CSSProperties } from 'react';
import type * as React from 'react';
import './ModelMenuTemplate.css';
export type ModelMenuTemplateValues = {
  cardRef?: React.Ref<HTMLDivElement>;
  rootTitle?: React.ReactNode;
  "chipRight"?: string | number;
  "chipBottom"?: string | number;
  chipTop?: string | number;
  width?: string | number;
  maxHeight?: string | number;
  "mdRoot"?: boolean;
  "modelRows"?: readonly {
    ref?: React.Ref<HTMLButtonElement>;
    expanded?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "hasIco"?: boolean;
    "iconKind"?: "provider" | "model";
    "mid"?: unknown;
    "model"?: unknown;
    "fallbackChannelIcon"?: boolean;
    "label"?: React.ReactNode;
    "value"?: React.ReactNode;
    "trailingAction"?: React.ReactNode;
  }[];
  "mdDrilled"?: boolean;
  "mdBack"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "mdTitle"?: React.ReactNode;
  "mdHeaderAction"?: {
    "label": React.ReactNode;
    "href"?: string;
    "title"?: string;
    "onClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "mdTag"?: React.ReactNode;
  "mdShowVendors"?: boolean;
  "mdVendors"?: readonly {
    "id"?: string;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "hasIco"?: boolean;
    "mid"?: unknown;
    "model"?: unknown;
    "name"?: React.ReactNode;
    "title"?: string;
    "tag"?: string | number;
    "has"?: boolean;
  }[];
  "onReorderVendors"?: (orderedIds: readonly string[]) => void;
  "mdShowItems"?: boolean;
  "mdItems"?: readonly {
    disabled?: boolean;
    title?: string;
    "on"?: boolean | string | number | boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "trailingAction"?: React.ReactNode;
    "dividerAfter"?: boolean;
    "groupHeader"?: React.ReactNode;
  }[];
};
export interface ModelMenuTemplateSlots {
  DrilledPage?: React.ReactNode;
  Content?: React.ReactNode;
  ChannelBar?: React.ReactNode;
  FileIcon?: (props: {
    "kind"?: unknown;
    "pid"?: unknown;
    "model"?: unknown;
    "size"?: unknown;
  }) => React.ReactNode;
}
export function ModelMenuTemplate({
  values,
  slots = {}
}: {
  values: ModelMenuTemplateValues;
  slots?: ModelMenuTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const vendorListRef = useRef<HTMLDivElement>(null);
  const [draggingVendorId, setDraggingVendorId] = useState<string | null>(null);
  const [previewVendorOrder, setPreviewVendorOrder] = useState<readonly string[] | null>(null);
  const suppressVendorClickRef = useRef<string | null>(null);
  const vendorDragRef = useRef<{
    pointerId: number;
    vendorId: string;
    startY: number;
    moved: boolean;
    latestIds: readonly string[];
  } | null>(null);

  const vendors = useMemo(() => {
    const raw = values.mdVendors ?? [];
    if (!previewVendorOrder) return raw;
    const byId = new Map(raw.filter((item) => item?.id).map((item) => [item!.id!, item]));
    const ordered = previewVendorOrder.map((id) => byId.get(id)).filter((item): item is NonNullable<typeof item> => Boolean(item));
    const rest = raw.filter((item) => !item?.id || !previewVendorOrder.includes(item.id));
    return [...ordered, ...rest];
  }, [previewVendorOrder, values.mdVendors]);

  const moveVendorId = (ids: readonly string[], from: number, to: number): string[] => {
    if (from === to || from < 0 || to < 0 || from >= ids.length || to >= ids.length) return [...ids];
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    return next;
  };

  const renderRowIcon = (mrw: NonNullable<ModelMenuTemplateValues["modelRows"]>[number]) => {
    if (!mrw?.hasIco) return null;
    const rendered = slots.FileIcon?.({
      "kind": mrw.iconKind ?? "model",
      "pid": mrw?.mid,
      "model": mrw?.model,
      "size": "12"
    });
    if (rendered) {
      return <div className="sc-host" data-sc-name="鸿宝书 文件图标">{rendered}</div>;
    }
    if (mrw.fallbackChannelIcon) {
      return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "none" }}>
        <circle cx="12" cy="5" r="2.5" />
        <circle cx="6" cy="19" r="2.5" />
        <circle cx="18" cy="19" r="2.5" />
        <path d="M12 7.5v4M12 11.5 6 16.5M12 11.5l6 5" />
      </svg>;
    }
    return null;
  };

  return <>
    {slots.ChannelBar}
    <div ref={values.cardRef} data-screen-label="模型选择器" style={{
      "position": "fixed",
      "right": values.chipRight,
      "bottom": values.chipBottom,
      "top": values.chipTop,
      "width": values.width ?? "236px",
      "background": "var(--surface-elevated)",
      "borderRadius": "11px",
      "border": "1px solid var(--border-subtle)",
      "boxShadow": "var(--shadow-pop)",
      "padding": "5px",
      "zIndex": "119"
    } as CSSProperties}>
      {Boolean(values.mdRoot) && <>
        {values.rootTitle && <div style={{ padding: '7px 9px', fontSize: 12, fontWeight: 500, borderBottom: '1px solid var(--border-subtle)', marginBottom: 4 }}>{values.rootTitle}</div>}
        {(values.modelRows ?? []).map((mrw, index0) => <Fragment key={index0}>
          {mrw?.trailingAction ? (
            <div className="hbs-modelmenu-1 hbs-modelmenu-row-split">
              <button type="button" onClick={mrw?.click} className="hbs-modelmenu-row-main">
                {renderRowIcon(mrw)}
                <span style={{
                  "flex": "none",
                  "fontSize": "12.5px",
                  "color": "var(--text-secondary)",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {mrw?.label}
                </span>
                <span style={{
                  "flex": "1",
                  "minWidth": "0",
                  "textAlign": "right",
                  "fontSize": "12.5px",
                  "color": "var(--text-primary)",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {mrw?.value}
                </span>
              </button>
              {mrw.trailingAction}
              <span onClick={mrw?.click} aria-hidden="true" style={{
                "flex": "none",
                "display": "inline-flex",
                "alignItems": "center",
                "cursor": "pointer"
              } as CSSProperties}>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </span>
            </div>
          ) : (
            <button ref={mrw.ref} type="button" aria-expanded={mrw.expanded} onClick={mrw?.click} className="hbs-modelmenu-1" style={{
              "width": "100%",
              "display": "flex",
              "alignItems": "center",
              "gap": "8px",
              "height": "32px",
              "padding": "0 9px",
              "borderRadius": "7px",
              "cursor": "pointer"
            } as CSSProperties}>
              {renderRowIcon(mrw)}
              <span style={{
                "flex": "none",
                "fontSize": "12.5px",
                "color": "var(--text-secondary)",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {mrw?.label}
              </span>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "textAlign": "right",
                "fontSize": "12.5px",
                "color": "var(--text-primary)",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {mrw?.value}
              </span>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d="m9 18 6-6-6-6" />
              </svg>
            </button>
          )}
        </Fragment>)}
        {slots.Content}
      </>}
      {Boolean(values.mdDrilled) && (slots.DrilledPage ?? <>
        {values.mdHeaderAction ? (
          <div className="hbs-modelmenu-header">
            <button type="button" onClick={values.mdBack} aria-label={uiText("返回")} className="hbs-modelmenu-2 hbs-modelmenu-header-back">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d="m15 18-6-6 6-6" />
              </svg>
              <span className="hbs-modelmenu-header-title">
                {values.mdTitle}
              </span>
            </button>
            <a
              href={values.mdHeaderAction.href}
              data-hbs-tooltip={values.mdHeaderAction.title}
              data-model-missing-link="true"
              onClick={values.mdHeaderAction.onClick}
              className="hbs-modelmenu-header-action"
            >
              {values.mdHeaderAction.label}
            </a>
            {values.mdTag ? (
              <span className="hbs-modelmenu-header-tag">
                {values.mdTag}
              </span>
            ) : null}
          </div>
        ) : (
          <button type="button" onClick={values.mdBack} aria-label={uiText("返回")} className={["hbs-modelmenu-2"].filter(Boolean).join(' ')} style={{
            "width": "100%",
            "display": "flex",
            "alignItems": "center",
            "gap": "6px",
            "height": "30px",
            "padding": "0 7px",
            "borderRadius": "7px",
            "cursor": "pointer"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="m15 18-6-6 6-6" />
            </svg>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "textAlign": "left",
              "fontSize": "12px",
              "fontWeight": "500",
              "color": "var(--text-primary)",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.mdTitle}
            </span>
            <span style={{
              "flex": "none",
              "fontSize": "10.5px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.mdTag}
            </span>
          </button>
        )}
        <div style={{
          "height": "1px",
          "background": "var(--border-subtle)",
          "margin": "3px 6px 5px"
        } as CSSProperties} />
        <div ref={vendorListRef} style={{
          "maxHeight": values.maxHeight ?? "280px",
          "overflowY": "auto",
          "overflowX": "hidden"
        } as CSSProperties}>
          {Boolean(values.mdShowItems) && <>
            {(values.mdItems ?? []).map((mi, index2) => <Fragment key={index2}>
              {mi?.groupHeader ? (
                <div
                  role="presentation"
                  className={index2 > 0 ? "hbs-modelmenu-group-header hbs-modelmenu-group-header--separated" : "hbs-modelmenu-group-header"}
                >
                  {mi.groupHeader}
                </div>
              ) : null}
              {mi?.trailingAction ? (
                <div className="hbs-modelmenu-4 hbs-modelmenu-item-split" style={{ opacity: mi?.disabled ? 0.55 : undefined }}>
                  <button
                    type="button"
                    role="option"
                    disabled={mi?.disabled}
                    data-hbs-tooltip={mi?.title}
                    aria-description={mi?.disabled ? mi.title : undefined}
                    aria-selected={mi?.on as React.AriaAttributes["aria-selected"]}
                    onClick={mi?.click}
                    className="hbs-modelmenu-item-main"
                    style={{ cursor: mi?.disabled ? "default" : "pointer" }}
                  >
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "fontSize": "12px",
                      "color": "var(--text-primary)",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap",
                      "textAlign": "left"
                    } as CSSProperties}>
                      {mi?.name}
                    </span>
                  </button>
                  {mi.trailingAction}
                  {Boolean(mi?.on) && (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
                      "flex": "none"
                    } as CSSProperties}>
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                  )}
                </div>
              ) : (
                <button type="button" role="option" disabled={mi?.disabled} data-hbs-tooltip={mi?.title} aria-description={mi?.disabled ? mi.title : undefined} aria-selected={mi?.on as React.AriaAttributes["aria-selected"]} onClick={mi?.click} className={["hbs-modelmenu-4"].filter(Boolean).join(' ')} style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px",
                  "height": "28px",
                  "padding": "0 9px",
                  "borderRadius": "7px",
                  "cursor": mi?.disabled ? "default" : "pointer",
                  "opacity": mi?.disabled ? 0.55 : undefined
                } as CSSProperties}>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "12px",
                    "color": "var(--text-primary)",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap",
                    "textAlign": "left"
                  } as CSSProperties}>
                    {mi?.name}
                  </span>
                  {Boolean(mi?.on) && <>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
                      "flex": "none"
                    } as CSSProperties}>
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                  </>}
                </button>
              )}
              {Boolean(mi?.dividerAfter) && (
                <div style={{ height: "1px", background: "var(--border-subtle)", margin: "4px 6px" } as CSSProperties} />
              )}
            </Fragment>)}
          </>}
          {Boolean(values.mdShowVendors) && <>
            {vendors.map((mv, index1) => {
              const vendorId = mv?.id;
              const reorderable = Boolean(vendorId && values.onReorderVendors && vendors.length > 1);
              return <Fragment key={vendorId ?? index1}>
                <button
                  type="button"
                  data-hbs-tooltip={draggingVendorId ? undefined : mv?.title}
                  data-vendor-id={vendorId}
                  data-vendor-dragging={vendorId && draggingVendorId === vendorId ? "true" : undefined}
                  onPointerDown={reorderable ? (event) => {
                    if (event.button !== 0 || !vendorId) return;
                    const ids = vendors.map((item) => item?.id).filter((id): id is string => Boolean(id));
                    vendorDragRef.current = { pointerId: event.pointerId, vendorId, startY: event.clientY, moved: false, latestIds: ids };
                  } : undefined}
                  onPointerMove={reorderable ? (event) => {
                    const state = vendorDragRef.current;
                    if (!state || state.pointerId !== event.pointerId) return;
                    if (!state.moved && Math.abs(event.clientY - state.startY) < 5) return;
                    if (!state.moved) {
                      state.moved = true;
                      setDraggingVendorId(state.vendorId);
                      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* test env */ }
                    }
                    const container = vendorListRef.current;
                    if (!container) return;
                    const rows = [...container.querySelectorAll<HTMLElement>('[data-vendor-id]')];
                    const from = state.latestIds.indexOf(state.vendorId);
                    if (from < 0) return;
                    let to = rows.length - 1;
                    for (let idx = 0; idx < rows.length; idx++) {
                      const rect = rows[idx]!.getBoundingClientRect();
                      const mid = rect.height > 0 ? rect.top + rect.height / 2 : idx * 28 + 14;
                      if (event.clientY < mid) { to = idx; break; }
                    }
                    const next = moveVendorId(state.latestIds, from, to);
                    state.latestIds = next;
                    setPreviewVendorOrder(next);
                  } : undefined}
                  onPointerUp={reorderable ? (event) => {
                    const state = vendorDragRef.current;
                    if (!state || state.pointerId !== event.pointerId) return;
                    vendorDragRef.current = null;
                    setDraggingVendorId(null);
                    setPreviewVendorOrder(null);
                    if (state.moved) {
                      suppressVendorClickRef.current = state.vendorId;
                      values.onReorderVendors?.(state.latestIds);
                    }
                  } : undefined}
                  onPointerCancel={reorderable ? () => {
                    vendorDragRef.current = null;
                    setDraggingVendorId(null);
                    setPreviewVendorOrder(null);
                  } : undefined}
                  onKeyDown={reorderable ? (event) => {
                    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const ids = vendors.map((item) => item?.id).filter((id): id is string => Boolean(id));
                    const target = event.key === 'ArrowUp' ? Math.max(0, index1 - 1) : Math.min(ids.length - 1, index1 + 1);
                    if (target !== index1) values.onReorderVendors?.(moveVendorId(ids, index1, target));
                  } : undefined}
                  onClick={(event) => {
                    if (vendorId && suppressVendorClickRef.current === vendorId) {
                      suppressVendorClickRef.current = null;
                      return;
                    }
                    mv?.click?.(event);
                  }}
                  className={["hbs-modelmenu-3"].filter(Boolean).join(' ')}
                  style={{
                    "width": "100%",
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "6px",
                    "height": "28px",
                    "padding": "0 9px",
                    "borderRadius": "7px",
                    "cursor": "pointer"
                  } as CSSProperties}
                >
                  {Boolean(mv?.hasIco) && (() => {
                    const icon = slots.FileIcon?.({ "kind": "provider", "pid": mv?.mid, "model": mv?.model, "size": "12" });
                    return icon ? <div className="sc-host" data-sc-name="鸿宝书 文件图标">{icon}</div> : null;
                  })()}
                  <span style={{
                    "flex": "0 1 auto",
                    "minWidth": "0",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "fontSize": "12px",
                    "color": "var(--text-primary)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {mv?.name}
                  </span>
                  <span style={{
                    "flex": "1 0 auto",
                    "minWidth": "0",
                    "textAlign": "left",
                    "fontSize": "10.5px",
                    "color": "var(--text-faint)",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {mv?.tag ? "· " + mv.tag : null}
                  </span>
                  {Boolean(mv?.has) && <>
                    <span style={{
                      "flex": "none",
                      "width": "5px",
                      "height": "5px",
                      "borderRadius": "50%",
                      "background": "var(--accent)"
                    } as CSSProperties} />
                  </>}
                  {reorderable && <span className="hbs-modelmenu-vendor-grip" aria-hidden="true">
                    <svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor">
                      <circle cx="4" cy="2.5" r="1" /><circle cx="8" cy="2.5" r="1" />
                      <circle cx="4" cy="6" r="1" /><circle cx="8" cy="6" r="1" />
                      <circle cx="4" cy="9.5" r="1" /><circle cx="8" cy="9.5" r="1" />
                    </svg>
                  </span>}
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                </button>
              </Fragment>;
            })}
          </>}
          {slots.Content}
        </div>
      </>)}
    </div>
  </>;
}
