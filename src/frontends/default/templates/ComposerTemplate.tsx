// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 输入器.dc.html. Baseline SHA-256: 67de9a6faff1874dacc361cd4df8b497c9ae4bd1ffabb1014e8cc739cedeb9ef. */
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { BookOpen, ChevronsDownUp, Cpu, Target } from 'lucide-react'
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, useRef, useState, type CSSProperties } from 'react';
import type * as React from 'react';
import './ComposerTemplate.css';
export type ComposerTemplateValues = {
  "rootRef"?: React.Ref<HTMLElement>;
  "boxEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "boxLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "boxDragStart"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "boxDragEnd"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "boxDragEnter"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "boxDragOver"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "boxDragLeave"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "boxDrop"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "boxPaste"?: React.EventHandler<React.ClipboardEvent<HTMLElement>>;
  "dragActive"?: boolean;
  "dragDirect"?: boolean;
  "dragAnnotate"?: boolean;
  "dragTitle"?: React.ReactNode;
  "dragHint"?: React.ReactNode;
  "boxBorder"?: string | number;
  "boxShadow"?: string | number;
  "cornerOp"?: string | number;
  "cornerOn"?: boolean;
  "cornerPE"?: string | number;
  "bigOn"?: boolean;
  "prevLabel"?: boolean | string | number;
  "onPrevClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "prevOff"?: boolean;
  "prevOn"?: boolean;
  "bigLabel"?: boolean | string | number;
  "onBigClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "bigOff"?: boolean;
  "slashOn"?: boolean;
  "slashRows"?: readonly {
    "on"?: boolean | string | number;
    "hover"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "run"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "d"?: string | number;
    "d2"?: string | number;
    "name"?: React.ReactNode;
    "canonical"?: string;
    "iconUrl"?: string;
    "source"?: string;
    "argumentHint"?: string;
    "desc"?: React.ReactNode;
  }[];
  "slashNoHit"?: boolean;
  "slashHasSkills"?: boolean;
  "slashSkills"?: readonly {
    "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "desc"?: React.ReactNode;
  }[];
  "capsOn"?: boolean;
  "capListOn"?: boolean;
  "capListTitle"?: React.ReactNode;
  "capListCopyLabel"?: string;
  "capListCopyAll"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "capListClose"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "capListSecs"?: readonly {
    "title"?: React.ReactNode;
    "onReorderRows"?: (orderedIds: readonly string[]) => void;
    "rows"?: readonly {
      "id"?: string;
      "isImage"?: boolean;
      "previewUrl"?: string;
      "notImage"?: boolean;
      "no"?: React.ReactNode;
      "hasFileIco"?: boolean;
      "fpath"?: unknown;
      "quote"?: React.ReactNode;
      "comment"?: React.ReactNode;
      "expandTextOn"?: boolean;
      "expandText"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "hasAtts"?: boolean;
      "atts"?: readonly {
        "isImg"?: boolean;
        "name"?: boolean | string | number;
        "isFile"?: boolean;
        "previewUrl"?: string;
        "open"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "hasAttMore"?: boolean;
      "attMore"?: React.ReactNode;
      "hasLog"?: boolean;
      "log"?: readonly {
        "x"?: React.ReactNode;
        "ws"?: 'pre' | 'pre-wrap';
      }[];
      "openOn"?: boolean;
      "previewOn"?: boolean;
      "editOn"?: boolean;
      "editLabel"?: string;
      "editIcon"?: 'pencil' | 'open';
      "preview"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "open"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "edit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "del"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "contextMenu"?: React.EventHandler<React.MouseEvent<HTMLElement>>;
      "moveUp"?: () => void;
      "moveDown"?: () => void;
    }[];
  }[];
  "capListMulti"?: boolean;
  "iconMode"?: unknown;
  "capsCollapsed"?: boolean;
  "capAll"?: {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "contextMenu"?: React.EventHandler<React.MouseEvent<HTMLElement>>;
    "copyTitle"?: string;
    "copy"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "open"?: boolean | string | number;
    "title"?: string | number;
    "bg"?: string | number;
    "bd"?: string | number;
    "p1"?: string | number;
    "label"?: React.ReactNode;
  };
  "capsSpread"?: boolean;
  "chipRowRef"?: React.Ref<HTMLElement>;
  "capChips"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "contextMenu"?: React.EventHandler<React.MouseEvent<HTMLElement>>;
    "copyTitle"?: string;
    "copy"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "open"?: boolean | string | number;
    "title"?: string | number;
    "bg"?: string | number;
    "bd"?: string | number;
    "noFileIco"?: boolean;
    "p1"?: string | number;
    "p2"?: string | number;
    "hasFileIco"?: boolean;
    "fpath"?: unknown;
    "isImg"?: boolean;
    /** 图片经编辑器改过：右下角一枚铅笔角标（V1；G10 落地前不喂）。 */
    "pencil"?: boolean;
    "thumbs"?: readonly {
      "ml"?: string | number;
      "previewUrl"?: string;
    }[];
    "label"?: React.ReactNode;
    "rmTitle"?: boolean | string | number | string | number;
    "remove"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  leadingCommandPill?: { id: string; label: string; title: string; onClick?: () => void };
  "taOn"?: boolean;
  "taRef"?: React.Ref<HTMLElement>;
  "placeholder"?: string | number;
  "value"?: string | number;
  "blocked"?: boolean | boolean | string | number;
  "onInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onKey"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onFocus"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onBlur"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onPasteFn"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onDragOverFn"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onDropFn"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "taH"?: string | number;
  "taMinH"?: string | number;
  "taMaxH"?: string | number;
  "taPadR"?: string | number;
  "previewOn"?: boolean;
  "prevEmpty"?: boolean;
  "prevHas"?: boolean;
  "previewBlocks"?: unknown;
  "onToastFn"?: unknown;
  "plusRef"?: React.Ref<HTMLElement>;
  "plusOpen"?: boolean | string | number | boolean;
  "onPlus"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "plusBg"?: string | number;
  "leftChips"?: readonly {
    "id"?: string;
    "aria"?: boolean | string | number;
    "expanded"?: boolean | string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "color"?: string | number;
    "bg"?: string | number;
    "hasRing"?: boolean;
    "ring"?: string | number;
    "ringSegments"?: readonly {
      readonly "color": string;
      readonly "percent": number;
    }[];
    "hasIcon"?: boolean;
    "p1"?: string | number;
    "p2"?: string | number;
    "hasLabel"?: boolean;
    "label"?: React.ReactNode;
  }[];
  "rightChips"?: readonly {
    "id"?: string;
    "aria"?: boolean | string | number;
    "expanded"?: boolean | string | number;
    "needsSelection"?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "padX"?: string | number;
    "color"?: string | number;
    "bg"?: string | number;
    "hasRing"?: boolean;
    "ring"?: string | number;
    "ringSegments"?: readonly {
      readonly "color": string;
      readonly "percent": number;
    }[];
    "hasIcon"?: boolean;
    "p1"?: string | number;
    "p2"?: string | number;
    "hasLabel"?: boolean;
    "label"?: React.ReactNode;
  }[];
  "showMic"?: boolean;
  "micState"?: 'idle' | 'recording' | 'transcribing';
  "micLevels"?: readonly number[];
  "onMic"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onMicCancel"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onMicSend"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "showLiveCall"?: boolean;
  "onLiveCall"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "liveCallExpanded"?: boolean;
  "hasContent"?: boolean;
  "generating"?: boolean;
  "onStop"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "notGenerating"?: boolean;
  "onSend"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  sendLabel?: string;
  sendDisabled?: boolean;
  sendUnavailableReason?: string;
  queueSend?: boolean;
  "sendBg"?: string | number;
  "sendShadow"?: string | number;
  "sendHoverBg"?: string | number;
  "menuRef"?: React.Ref<HTMLElement>;
  "plRoot"?: boolean;
  "plusAdds"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "p1"?: string | number;
    "p2"?: string | number;
    "label"?: React.ReactNode;
    "key"?: React.ReactNode;
  }[];
  "plusHasExts"?: boolean;
  "plusExts"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "initial"?: React.ReactNode;
    "name"?: React.ReactNode;
  }[];
  "plDrilled"?: boolean;
  "plBack"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "plTitle"?: React.ReactNode;
  "plTag"?: React.ReactNode;
  "plItems"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "t"?: React.ReactNode;
  }[];
};
export interface ComposerTemplateSlots {
  AttachmentStrip?: React.ReactNode;
  ModelControls?: React.ReactNode;
  CommandSearch?: React.ReactNode;
  ComposerWidgets?: React.ReactNode;
  ComposerMenuActions?: React.ReactNode;
  PredictionTrigger?: React.ReactNode;
  TurnControl?: React.ReactNode;
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
  }) => React.ReactNode;
  Blocks?: (props: {
    "blocks"?: unknown;
    "docTitle"?: unknown;
    "meta"?: unknown;
    "pad"?: unknown;
    "width"?: unknown;
    "font"?: unknown;
    "onToast"?: unknown;
  }) => React.ReactNode;
}
const COMPOSER_RING_PATH_LENGTH = 50.265;

type ComposerRingSegment = {
  readonly color: string;
  readonly percent: number;
};

function ComposerRingIcon({
  ring,
  segments,
}: {
  ring?: string | number;
  segments?: readonly ComposerRingSegment[];
}) {
  const renderedSegments: { color: string; length: number; offset: number }[] = [];
  let offsetPercent = 0;
  for (const segment of segments ?? []) {
    if (!Number.isFinite(segment.percent) || segment.percent <= 0) continue;
    const remaining = Math.max(0, 100 - offsetPercent);
    const clampedPercent = Math.min(segment.percent, remaining);
    if (clampedPercent <= 0) continue;
    renderedSegments.push({
      color: segment.color,
      length: (clampedPercent / 100) * COMPOSER_RING_PATH_LENGTH,
      offset: (offsetPercent / 100) * COMPOSER_RING_PATH_LENGTH,
    });
    offsetPercent += clampedPercent;
  }
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" style={{
      "flex": "none",
      "transform": "rotate(-90deg)"
    } as CSSProperties}>
      <circle className="hbs-composer-ring-track" cx="10" cy="10" r="7.4" fill="none" stroke="var(--surface-2)" strokeWidth="2.6" />
      {renderedSegments.length > 0 ? renderedSegments.map((seg, index) => (
        <circle
          key={index}
          className="hbs-composer-ring-segment"
          cx="10"
          cy="10"
          r="7.4"
          pathLength={COMPOSER_RING_PATH_LENGTH}
          fill="none"
          stroke={seg.color}
          strokeWidth="2.6"
          strokeLinecap="butt"
          strokeDasharray={`${seg.length} ${COMPOSER_RING_PATH_LENGTH}`}
          strokeDashoffset={-seg.offset}
        />
      )) : (
        <circle className="hbs-composer-ring-segment" cx="10" cy="10" r="7.4" pathLength={COMPOSER_RING_PATH_LENGTH} fill="none" stroke="var(--accent)" strokeWidth="2.6" strokeLinecap="butt" strokeDasharray={ring as React.ComponentProps<"circle">["strokeDasharray"]} />
      )}
    </svg>
  );
}

export function ComposerTemplate({
  values,
  slots = {}
}: {
  values: ComposerTemplateValues;
  slots?: ComposerTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const rowDragRef = useRef<{
    pointerId: number;
    secIndex: number;
    fromIndex: number;
    startY: number;
    moved: boolean;
    insertSlot: number;
    orderedIds: readonly string[];
    onReorder: (orderedIds: readonly string[]) => void;
    containerEl: HTMLElement;
    captureEl: HTMLElement;
  } | null>(null);
  const [liftedRowKey, setLiftedRowKey] = useState<{ key: string; dy: number } | null>(null);
  const [rowDropIndicator, setRowDropIndicator] = useState<{ left: number; width: number; y: number } | null>(null);
  const suppressRowClickRef = useRef<string | null>(null);
  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：真图缩略图走 previewUrl（cr / tb / ip 三处）而不是母版的 el / hasEl / noEl 元素绑定；
        母版脚本里的 ResizeObserver 重量（宽度变了先摊开芯片行再量）与预览卡离开延时都落在 prototypeComposerViewModel 里；
        「编辑图片」钮与铅笔角标是 V1 的入口，G10 落地前 hook 不喂，钮不出。 */}
    <div className="hbs-composer" data-drag-active={values.dragActive ? '1' : undefined} data-drag-direct={values.dragDirect ? '1' : undefined} ref={values.rootRef as React.ComponentProps<"div">["ref"]} onMouseEnter={values.boxEnter} onMouseLeave={values.boxLeave} onDragStart={values.boxDragStart} onDragEnd={values.boxDragEnd} onDragEnter={values.boxDragEnter} onDragOver={values.boxDragOver} onDragLeave={values.boxDragLeave} onDrop={values.boxDrop} onPaste={values.boxPaste} style={{
      "position": "relative",
      "background": "var(--surface-elevated)",
      "borderRadius": "16px",
      "border": "1px solid " + (values.boxBorder ?? ''),
      "boxShadow": values.boxShadow,
      "transition": "border-color 150ms ease,box-shadow 150ms ease",
      "fontFamily": "var(--font-family, 'Inter','Segoe UI','PingFang SC','Microsoft YaHei',-apple-system,sans-serif)"
    } as CSSProperties}>
      {Boolean(values.dragActive) && (
        <div
          data-hbs-composer-dropzone="1"
          data-hbs-composer-dropzone-direct={values.dragDirect ? '1' : undefined}
          data-hbs-composer-dropzone-annotate={values.dragAnnotate ? '1' : undefined}
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: '4px',
            zIndex: 24,
            pointerEvents: 'none',
            borderRadius: '13px',
            border: values.dragDirect
              ? '1.5px dashed var(--accent)'
              : '1.5px dashed color-mix(in srgb, var(--accent) 68%, var(--border-strong))',
            background: values.dragDirect
              ? 'color-mix(in srgb, var(--surface-elevated) 86%, var(--accent) 14%)'
              : 'color-mix(in srgb, var(--surface-elevated) 92%, var(--accent) 8%)',
            transition: 'background 140ms ease, border-color 140ms ease',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '4px',
            padding: '10px 16px',
            textAlign: 'center',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '7px', color: 'var(--accent)', fontSize: '13px', fontWeight: 500 }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              {values.dragAnnotate ? (
                <>
                  <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                  <path d="m15 5 4 4" />
                </>
              ) : (
                <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              )}
            </svg>
            <span>{values.dragTitle ?? uiText('松开添加到会话附件区')}</span>
          </div>
          {Boolean(values.dragHint) && (
            <span style={{ fontSize: '11.5px', color: 'var(--text-tertiary)', lineHeight: 1.4 }}>
              {values.dragHint}
            </span>
          )}
        </div>
      )}
      {slots.TurnControl}
      <div className="hbs-composer-body">
      {slots.CommandSearch}
      {Boolean(values.slashOn) && <>
        <div data-screen-label="斜杠命令面板" role="listbox" aria-label={uiText("斜杠命令")} style={{
          "maxHeight": "224px",
          "overflowY": "auto",
          "overflowX": "hidden",
          "padding": "5px",
          "borderBottom": "1px solid var(--border-subtle)"
        } as CSSProperties}>
          {(values.slashRows ?? []).map((sl, index0) => <Fragment key={index0}>
            <button type="button" role="option" title={[sl.name, sl.canonical, sl.argumentHint, sl.source, sl.desc].filter(Boolean).join(' · ')} aria-selected={sl?.on as React.AriaAttributes["aria-selected"]} onMouseEnter={sl?.hover} onClick={sl?.run} style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "9px",
              "width": "100%",
              "height": "29px",
              "padding": "0 9px",
              "borderRadius": "7px",
              "cursor": "pointer",
              "background": sl?.bg
            } as CSSProperties}>
              {sl.iconUrl ? <img src={sl.iconUrl} alt="" width={13} height={13} style={{ flex: 'none', objectFit: 'contain' }} /> : <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d={sl?.d as React.ComponentProps<"path">["d"]} />
                <path d={sl?.d2 as React.ComponentProps<"path">["d"]} />
              </svg>}
              <span style={{
                "flex": "0 1 auto",
                "minWidth": "0",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "fontSize": "12.5px",
                "color": "var(--text-primary)",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {sl?.name}
              </span>
              {sl?.canonical && <span style={{ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', fontSize: '11px', color: 'var(--text-faint)', whiteSpace: 'nowrap' }}>{[sl.canonical, sl.argumentHint].filter(Boolean).join(' ')}</span>}
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "11.5px",
                "color": "var(--text-faint)",
                "textAlign": "right",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {sl.source}{sl.source && sl.desc ? ' · ' : ''}{sl.desc}
              </span>
            </button>
          </Fragment>)}
          {Boolean(values.slashNoHit) && <>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "height": "44px",
              "padding": "0 9px",
              "fontSize": "12px",
              "color": "var(--text-faint)"
            } as CSSProperties}>
              {uiText("没有匹配的命令或技能")}
            </div>
          </>}
          {Boolean(values.slashHasSkills) && <>
            <div>
              <div style={{
                "fontSize": "10.5px",
                "color": "var(--text-faint)",
                "padding": "8px 9px 4px 9px",
                "borderTop": "1px solid var(--border-subtle)",
                "marginTop": "4px"
              } as CSSProperties}>
                {uiText("技能")}
              </div>
              {(values.slashSkills ?? []).map((sq, index1) => <Fragment key={index1}>
                <button type="button" role="option" onClick={sq?.pick} className={["hbs-composer-3"].filter(Boolean).join(' ')} style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "9px",
                  "width": "100%",
                  "height": "29px",
                  "padding": "0 9px",
                  "borderRadius": "7px",
                  "cursor": "pointer"
                } as CSSProperties}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d="M4 21v-7" />
                    <path d="M12 21v-9M20 21v-5M2 14h4M10 12h4M18 16h4" />
                  </svg>
                  <span style={{
                    "flex": "none",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {sq?.name}
                  </span>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "11.5px",
                    "color": "var(--text-faint)",
                    "textAlign": "right",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {sq?.desc}
                  </span>
                </button>
              </Fragment>)}
            </div>
          </>}
        </div>
      </>}
      {Boolean(values.capsOn) && <>
        <div data-screen-label="会话附件区" style={{
          "position": "relative",
          "padding": "10px 15px 0"
        } as CSSProperties}>
          {Boolean(values.capListOn) && <>
            <AnchoredPopup onDismiss={values.capListClose as (() => void) | undefined} style={{
              "position": "absolute",
              "left": "4px",
              "bottom": "calc(100% + 6px)",
              "width": "340px",
              "maxWidth": "calc(100% - 8px)",
              "background": "var(--surface-elevated)",
              "border": "1px solid var(--border-subtle)",
              "borderRadius": "12px",
              "boxShadow": "var(--shadow-pop)",
              "padding": "9px 10px 4px",
              "zIndex": "75"
            } as CSSProperties}>
              <div style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "6px",
                "padding": "0 2px 4px"
              } as CSSProperties}>
                <span style={{
                  "flex": "1",
                  "minWidth": "0",
                  "fontSize": "11.5px",
                  "color": "var(--text-tertiary)",
                  "whiteSpace": "nowrap",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis"
                } as CSSProperties}>
                  {values.capListTitle}
                </span>
                {Boolean(values.capListCopyAll) && (
                  <button
                    type="button"
                    onClick={values.capListCopyAll}
                    aria-label={values.capListCopyLabel ?? uiText("复制全部")}
                    data-hbs-tooltip={values.capListCopyLabel ?? uiText("复制全部")}
                    className={["hbs-composer-6"].filter(Boolean).join(' ')}
                    style={{
                      "display": "inline-flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "flex": "none",
                      "width": "18px",
                      "height": "18px",
                      "borderRadius": "5px",
                      "color": "var(--text-tertiary)",
                      "cursor": "pointer"
                    } as CSSProperties}
                  >
                    <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  </button>
                )}
                <button type="button" onClick={values.capListClose} aria-label={uiText("关闭清单")} data-hbs-tooltip={uiText("关闭清单")} className={["hbs-composer-4"].filter(Boolean).join(' ')} style={{
                  "display": "inline-block",
                  "flex": "none",
                  "width": "14px",
                  "height": "14px",
                  "lineHeight": "13px",
                  "textAlign": "center",
                  "fontSize": "13px",
                  "color": "var(--text-tertiary)",
                  "cursor": "pointer"
                } as CSSProperties}>
                  {"×"}
                </button>
              </div>
              {rowDropIndicator && (
                <div
                  aria-hidden="true"
                  style={{
                    position: 'fixed',
                    left: `${rowDropIndicator.left}px`,
                    width: `${rowDropIndicator.width}px`,
                    top: `${rowDropIndicator.y}px`,
                    height: '2px',
                    borderRadius: '999px',
                    background: 'var(--accent)',
                    pointerEvents: 'none',
                    zIndex: 155,
                  }}
                />
              )}
              {(values.capListSecs ?? []).map((cs, index2) => <Fragment key={index2}>
                <div data-cap-sec={index2}>
                  {Boolean(values.capListMulti) && <>
                    <div style={{
                      "padding": "7px 2px 1px",
                      "fontSize": "11px",
                      "color": "var(--text-faint)",
                      "whiteSpace": "nowrap",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis"
                    } as CSSProperties}>
                      {cs?.title}
                    </div>
                  </>}
                  {(cs?.rows ?? []).map((cr, index3) => <Fragment key={cr?.id ?? index3}>
                    <div
                      data-cap-row-id={cr?.id}
                      onContextMenu={cr?.contextMenu}
                      onPointerDown={cs?.onReorderRows && (cs?.rows?.length ?? 0) > 1 && cr?.id ? (event) => {
                        if (event.button !== 0 || rowDragRef.current) return;
                        const target = event.target as HTMLElement | null;
                        if (target?.closest('button')) return;
                        const containerEl = event.currentTarget.parentElement;
                        if (!containerEl) return;
                        const orderedIds = (cs.rows ?? []).map((r) => r?.id).filter((id): id is string => Boolean(id));
                        if (orderedIds.length <= 1) return;
                        rowDragRef.current = {
                          pointerId: event.pointerId,
                          secIndex: index2,
                          fromIndex: index3,
                          startY: event.clientY,
                          moved: false,
                          insertSlot: index3,
                          orderedIds,
                          onReorder: cs.onReorderRows!,
                          containerEl,
                          captureEl: event.currentTarget,
                        };
                      } : undefined}
                      onPointerMove={cs?.onReorderRows ? (event) => {
                        const session = rowDragRef.current;
                        if (!session || session.pointerId !== event.pointerId) return;
                        const dy = event.clientY - session.startY;
                        if (!session.moved) {
                          if (Math.abs(dy) < 5) return;
                          session.moved = true;
                          try { session.captureEl.setPointerCapture?.(event.pointerId); } catch { /* noop */ }
                        }
                        const rowKey = `${session.secIndex}:${session.fromIndex}`;
                        setLiftedRowKey({ key: rowKey, dy });
                        const children = Array.from(session.containerEl.querySelectorAll<HTMLElement>('[data-cap-row-id]'));
                        const rects = children.map((el, i) => {
                          const r = el.getBoundingClientRect();
                          const shift = i === session.fromIndex ? dy : 0;
                          return { top: r.top - shift, bottom: r.bottom - shift, midY: r.top - shift + r.height / 2, left: r.left, width: r.width };
                        });
                        let slot = rects.length;
                        for (let i = 0; i < rects.length; i += 1) {
                          if (event.clientY < rects[i]!.midY) { slot = i; break; }
                        }
                        session.insertSlot = slot;
                        if (slot === session.fromIndex || slot === session.fromIndex + 1) {
                          setRowDropIndicator(null);
                        } else {
                          const refRect = slot < rects.length ? rects[slot]! : rects[rects.length - 1]!;
                          const y = slot < rects.length ? refRect.top : refRect.bottom;
                          setRowDropIndicator({ left: Math.round(refRect.left), width: Math.round(refRect.width), y: Math.round(y) });
                        }
                      } : undefined}
                      onPointerUp={cs?.onReorderRows ? (event) => {
                        const session = rowDragRef.current;
                        if (!session || session.pointerId !== event.pointerId) return;
                        rowDragRef.current = null;
                        try { session.captureEl.releasePointerCapture?.(event.pointerId); } catch { /* noop */ }
                        setLiftedRowKey(null);
                        setRowDropIndicator(null);
                        if (!session.moved) return;
                        const clickedId = cr?.id ?? '';
                        suppressRowClickRef.current = clickedId;
                        setTimeout(() => { if (suppressRowClickRef.current === clickedId) suppressRowClickRef.current = null; }, 80);
                        const targetIndex = session.insertSlot > session.fromIndex ? session.insertSlot - 1 : session.insertSlot;
                        if (targetIndex !== session.fromIndex && targetIndex >= 0 && targetIndex < session.orderedIds.length) {
                          const next = [...session.orderedIds];
                          const [movedItem] = next.splice(session.fromIndex, 1);
                          next.splice(targetIndex, 0, movedItem!);
                          session.onReorder(next);
                        }
                      } : undefined}
                      onPointerCancel={cs?.onReorderRows ? (event) => {
                        const session = rowDragRef.current;
                        if (!session || session.pointerId !== event.pointerId) return;
                        rowDragRef.current = null;
                        try { session.captureEl.releasePointerCapture?.(event.pointerId); } catch { /* noop */ }
                        setLiftedRowKey(null);
                        setRowDropIndicator(null);
                      } : undefined}
                      className={["hbs-block"].filter(Boolean).join(' ')}
                      style={{
                        "display": "flex",
                        "alignItems": "flex-start",
                        "gap": "8px",
                        "padding": "7px 2px",
                        "borderTop": "1px solid var(--border-subtle)",
                        "position": liftedRowKey?.key === `${index2}:${index3}` ? "relative" : undefined,
                        "zIndex": liftedRowKey?.key === `${index2}:${index3}` ? 5 : undefined,
                        "translate": liftedRowKey?.key === `${index2}:${index3}` ? `0px ${liftedRowKey.dy}px` : undefined,
                        "background": liftedRowKey?.key === `${index2}:${index3}` ? "var(--surface-elevated)" : undefined,
                      } as CSSProperties}
                    >
                      <div
                        role={cr?.preview ? "button" : undefined}
                        tabIndex={cr?.preview || cr?.moveUp || cr?.moveDown ? 0 : undefined}
                        onClick={cr?.preview ? (event) => {
                          if (cr.id && suppressRowClickRef.current === cr.id) {
                            event.preventDefault();
                            event.stopPropagation();
                            suppressRowClickRef.current = null;
                            return;
                          }
                          cr.preview?.(event);
                        } : undefined}
                        onKeyDown={(event) => {
                          if (event.altKey && event.key === "ArrowUp" && cr?.moveUp) {
                            event.preventDefault();
                            event.stopPropagation();
                            cr.moveUp();
                            return;
                          }
                          if (event.altKey && event.key === "ArrowDown" && cr?.moveDown) {
                            event.preventDefault();
                            event.stopPropagation();
                            cr.moveDown();
                            return;
                          }
                          if (cr?.preview && event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                            event.preventDefault();
                            cr.preview(event);
                          }
                        }}
                        style={{
                          "flex": "1",
                          "minWidth": "0",
                          "display": "flex",
                          "alignItems": "flex-start",
                          "gap": "8px",
                          "cursor": cr?.preview ? "pointer" : (cs?.onReorderRows && (cs?.rows?.length ?? 0) > 1 ? "grab" : undefined),
                          "borderRadius": "6px"
                        } as CSSProperties}
                      >
                      {Boolean(cr?.isImage) && <>
                        <span aria-hidden="true" style={{
                          "flex": "none",
                          "display": "flex",
                          "alignItems": "center",
                          "justifyContent": "center",
                          "width": "56px",
                          "height": "42px",
                          "borderRadius": "6px",
                          "background": "var(--surface-2)",
                          "color": "var(--text-faint)",
                          "overflow": "hidden"
                        } as CSSProperties}>
                          {cr?.previewUrl ? <img src={cr.previewUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: 'inherit' }} /> : <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                            <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                          </svg>}
                        </span>
                      </>}
                      {Boolean(cr?.notImage) && <>
                        <span style={{
                          "flex": "none",
                          "width": "15px",
                          "height": "15px",
                          "borderRadius": "50%",
                          "background": "var(--accent)",
                          "color": "var(--accent-contrast)",
                          "fontSize": "9.5px",
                          "lineHeight": "15px",
                          "textAlign": "center",
                          "marginTop": "2px"
                        } as CSSProperties}>
                          {cr?.no}
                        </span>
                      </>}
                      <div style={{
                        "flex": "1",
                        "minWidth": "0",
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "2px"
                      } as CSSProperties}>
                        <div style={{
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "6px",
                          "minWidth": "0"
                        } as CSSProperties}>
                          {Boolean(cr?.hasFileIco) && <>
                            <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                              {slots.FileIcon?.({
                                "kind": "file",
                                "path": cr?.fpath,
                                "size": "14",
                                "mode": values.iconMode
                              })}
                            </div>
                          </>}
                          <span style={{
                            "flex": "1",
                            "minWidth": "0",
                            "fontSize": "12px",
                            "color": "var(--text-primary)",
                            "whiteSpace": "nowrap",
                            "overflow": "hidden",
                            "textOverflow": "ellipsis"
                          } as CSSProperties}>
                            {cr?.quote}
                          </span>
                        </div>
                        {Boolean(cr?.comment) && <>
                          <span style={{
                            "fontSize": "11.5px",
                            "lineHeight": "1.55",
                            "color": "var(--text-tertiary)",
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {cr?.comment}
                          </span>
                        </>}
                        {Boolean(cr?.expandTextOn) && cr?.expandText && <>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              cr.expandText?.(event);
                            }}
                            className={["hbs-composer-5"].filter(Boolean).join(' ')}
                            style={{
                              "alignSelf": "flex-start",
                              "fontSize": "11px",
                              "color": "var(--text-tertiary)",
                              "cursor": "pointer",
                              "textDecoration": "underline",
                              "textUnderlineOffset": "2px"
                            } as CSSProperties}
                          >
                            {uiText("在文本框中显示")} {"›"}
                          </button>
                        </>}
                        {Boolean(cr?.hasAtts) && <>
                          <div style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "5px",
                            "marginTop": "3px"
                          } as CSSProperties}>
                            {(cr?.atts ?? []).map((ca, index4) => <Fragment key={index4}>
                              <span
                                role={ca?.open ? "button" : undefined}
                                tabIndex={ca?.open ? 0 : undefined}
                                onClick={ca?.open}
                                style={{ cursor: ca?.open ? "pointer" : undefined }}
                              >
                                {Boolean(ca?.isImg) && <>
                                  <span aria-label={ca?.name as React.AriaAttributes["aria-label"]} style={{
                                    "display": "flex",
                                    "alignItems": "center",
                                    "justifyContent": "center",
                                    "width": "18px",
                                    "height": "18px",
                                    "borderRadius": "4px",
                                    "background": "var(--surface-2)",
                                    "color": "var(--text-faint)"
                                  } as CSSProperties}>
                                    {ca?.previewUrl ? <img src={ca.previewUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'inherit' }} /> : <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                                      <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                                      <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                                    </svg>}
                                  </span>
                                </>}
                                {Boolean(ca?.isFile) && <>
                                  <span style={{
                                    "display": "flex",
                                    "alignItems": "center",
                                    "justifyContent": "center",
                                    "width": "18px",
                                    "height": "18px",
                                    "borderRadius": "4px",
                                    "background": "var(--surface-2)"
                                  } as CSSProperties}>
                                    <div className="sc-host" data-sc-name="鸿宝书 文件图标" style={{
                                      "height": "12px"
                                    } as CSSProperties}>
                                      {slots.FileIcon?.({
                                        "kind": "file",
                                        "path": ca?.name,
                                        "size": "12",
                                        "mode": values.iconMode
                                      })}
                                    </div>
                                  </span>
                                </>}
                              </span>
                            </Fragment>)}
                            {Boolean(cr?.hasAttMore) && <>
                              <span style={{
                                "fontSize": "10.5px",
                                "color": "var(--text-faint)"
                              } as CSSProperties}>
                                {cr?.attMore}
                              </span>
                            </>}
                          </div>
                        </>}
                        {Boolean(cr?.hasLog) && <>
                          <div style={{
                            "marginTop": "4px",
                            "borderRadius": "7px",
                            "background": "var(--code-bg)",
                            "padding": "6px 8px",
                            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                            "fontSize": "11px",
                            "lineHeight": "1.7",
                            "color": "var(--text-secondary)"
                          } as CSSProperties}>
                            {(cr?.log ?? []).map((lg, index5) => <Fragment key={index5}>
                              <div style={{
                                "whiteSpace": lg?.ws ?? "pre",
                                "overflow": "hidden",
                                "textOverflow": "ellipsis",
                                "overflowWrap": "anywhere"
                              } as CSSProperties}>
                                {lg?.x}
                              </div>
                            </Fragment>)}
                          </div>
                          {cr?.openOn !== false && <button type="button" onClick={cr?.open} className={["hbs-composer-5"].filter(Boolean).join(' ')} style={{
                            "alignSelf": "flex-start",
                            "marginTop": "4px",
                            "fontSize": "11px",
                            "color": "var(--accent)",
                            "cursor": "pointer",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {uiText("在 GitHub 上打开 ↗")}
                          </button>}
                        </>}
                      </div>
                      </div>
                      <div data-reveal="row" style={{
                        "flex": "none",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "2px",
                        "opacity": "0.55",
                        "transition": "opacity 140ms ease"
                      } as CSSProperties}>
                        {Boolean(cr?.previewOn) && <button type="button" onClick={cr?.preview} data-hbs-tooltip={uiText("预览")} aria-label={uiText("预览")} className={["hbs-composer-6"].filter(Boolean).join(' ')} style={{
                          "width": "22px",
                          "height": "22px",
                          "borderRadius": "6px",
                          "display": "flex",
                          "alignItems": "center",
                          "justifyContent": "center",
                          "cursor": "pointer",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                        </button>}
                        {cr?.editOn !== false && <button type="button" onClick={cr?.edit} data-hbs-tooltip={cr?.editLabel ?? uiText("编辑")} aria-label={cr?.editLabel ?? uiText("编辑")} className={["hbs-composer-6"].filter(Boolean).join(' ')} style={{
                          "width": "22px",
                          "height": "22px",
                          "borderRadius": "6px",
                          "display": "flex",
                          "alignItems": "center",
                          "justifyContent": "center",
                          "cursor": "pointer",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                            {cr?.editIcon === 'open' ? (
                              <>
                                <rect x="3" y="3" width="18" height="18" rx="2" />
                                <line x1="15" y1="3" x2="15" y2="21" />
                              </>
                            ) : (
                              <>
                                <path d="M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z" />
                                <path d="m15 5 4 4" />
                              </>
                            )}
                          </svg>
                        </button>}
                        <button type="button" onClick={cr?.del} data-hbs-tooltip={uiText("删除")} aria-label={uiText("删除")} className={["hbs-composer-7"].filter(Boolean).join(' ')} style={{
                          "width": "22px",
                          "height": "22px",
                          "borderRadius": "6px",
                          "display": "flex",
                          "alignItems": "center",
                          "justifyContent": "center",
                          "cursor": "pointer",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3 6h18" />
                            <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  </Fragment>)}
                </div>
              </Fragment>)}
            </AnchoredPopup>
          </>}
          {slots.AttachmentStrip ? slots.AttachmentStrip : <>
          {Boolean(values.capsCollapsed) && <>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "6px"
            } as CSSProperties}>
              <button type="button" onClick={values.capAll?.click} onContextMenu={values.capAll?.contextMenu} aria-expanded={values.capAll?.open as React.AriaAttributes["aria-expanded"]} title={values.capAll?.title as React.ComponentProps<"button">["title"]} className={["hbs-composer-8"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "display": "flex",
                "alignItems": "center",
                "gap": "6px",
                "height": "24px",
                "padding": "0 9px",
                "borderRadius": "8px",
                "cursor": "pointer",
                "background": values.capAll?.bg,
                "border": "1px solid " + (values.capAll?.bd ?? '')
              } as CSSProperties}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d={values.capAll?.p1 as React.ComponentProps<"path">["d"]} />
                </svg>
                <span style={{
                  "fontSize": "11.5px",
                  "color": "var(--text-primary)",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {values.capAll?.label}
                </span>
                {Boolean(values.capAll?.copy) && (
                  <span role="button" tabIndex={0} aria-label={values.capAll?.copyTitle ?? uiText("复制全部")} title={values.capAll?.copyTitle ?? uiText("复制全部")} onClick={values.capAll?.copy} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); values.capAll?.copy?.(event); } }} className={["hbs-composer-10"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "display": "flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "width": "15px",
                    "height": "15px",
                    "marginRight": "-2px",
                    "borderRadius": "5px",
                    "color": "var(--text-faint)",
                    "cursor": "pointer"
                  } as CSSProperties}>
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  </span>
                )}
              </button>
            </div>
          </>}
          {Boolean(values.capsSpread) && <>
            <div ref={values.chipRowRef as React.ComponentProps<"div">["ref"]} style={{
              "display": "flex",
              "alignItems": "center",
              "flexWrap": "wrap",
              "gap": "6px",
              "maxHeight": "54px",
              "paddingRight": "30px",
              "overflow": "hidden"
            } as CSSProperties}>
              {(values.capChips ?? []).map((cp, index6) => <Fragment key={index6}>
                <button type="button" onClick={cp?.click} onContextMenu={cp?.contextMenu} aria-expanded={cp?.open as React.AriaAttributes["aria-expanded"]} title={cp?.title as React.ComponentProps<"button">["title"]} className={["hbs-composer-9"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "6px",
                  "height": "24px",
                  "padding": "0 9px",
                  "borderRadius": "8px",
                  "cursor": "pointer",
                  "background": cp?.bg,
                  "border": "1px solid " + (cp?.bd ?? '')
                } as CSSProperties}>
                  {Boolean(cp?.noFileIco) && <>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                      "flex": "none"
                    } as CSSProperties}>
                      <path d={cp?.p1 as React.ComponentProps<"path">["d"]} />
                      <path d={cp?.p2 as React.ComponentProps<"path">["d"]} />
                    </svg>
                  </>}
                  {Boolean(cp?.hasFileIco) && <>
                    <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                      {slots.FileIcon?.({
                        "kind": "file",
                        "path": cp?.fpath,
                        "size": "14",
                        "mode": values.iconMode
                      })}
                    </div>
                  </>}
                  {Boolean(cp?.isImg) && <>
                    <span aria-hidden="true" style={{
                      "position": "relative",
                      "flex": "none",
                      "display": "inline-flex",
                      "alignItems": "center"
                    } as CSSProperties}>
                      {(cp?.thumbs ?? []).map((tb, index7) => <Fragment key={index7}>
                        <span style={{
                          "display": "flex",
                          "alignItems": "center",
                          "justifyContent": "center",
                          "width": "18px",
                          "height": "18px",
                          "marginLeft": tb?.ml,
                          "borderRadius": "3px",
                          "background": "var(--surface-2)",
                          "color": "var(--text-faint)",
                          "boxShadow": "0 0 0 1.5px var(--surface-elevated)",
                          "overflow": "hidden"
                        } as CSSProperties}>
                          {tb?.previewUrl ? <img src={tb.previewUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'inherit' }} /> : <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                            <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
                          </svg>}
                        </span>
                      </Fragment>)}
                      {Boolean(cp?.pencil) && <>
                        <span style={{
                          "position": "absolute",
                          "right": "-3px",
                          "bottom": "-4px",
                          "display": "flex",
                          "alignItems": "center",
                          "justifyContent": "center",
                          "width": "12px",
                          "height": "12px",
                          "borderRadius": "4px",
                          "background": "var(--surface-elevated)",
                          "color": "var(--text-faint)"
                        } as CSSProperties}>
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z" />
                          </svg>
                        </span>
                      </>}
                    </span>
                  </>}
                  <span style={{
                    "fontSize": "11.5px",
                    "color": "var(--text-primary)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {cp?.label}
                  </span>
                  {Boolean(cp?.copy) && (
                    <span role="button" tabIndex={0} aria-label={cp?.copyTitle ?? uiText("复制全部")} title={cp?.copyTitle ?? uiText("复制全部")} onClick={cp?.copy} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); cp?.copy?.(event); } }} className={["hbs-composer-10"].filter(Boolean).join(' ')} style={{
                      "flex": "none",
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "width": "15px",
                      "height": "15px",
                      "marginRight": "-3px",
                      "borderRadius": "5px",
                      "color": "var(--text-faint)",
                      "cursor": "pointer"
                    } as CSSProperties}>
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                    </span>
                  )}
                  <span role="button" aria-label={cp?.rmTitle as React.AriaAttributes["aria-label"]} title={cp?.rmTitle as React.ComponentProps<"span">["title"]} onClick={cp?.remove} className={["hbs-composer-10"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "display": "flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "width": "15px",
                    "height": "15px",
                    "marginRight": "-3px",
                    "borderRadius": "5px",
                    "color": "var(--text-faint)",
                    "cursor": "pointer"
                  } as CSSProperties}>
                    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                      <path d="M18 6 6 18" />
                      <path d="m6 6 12 12" />
                    </svg>
                  </span>
                </button>
              </Fragment>)}
            </div>
          </>}
          </>}
        </div>
      </>}
      {/* Editor actions own a layout column, independent of queue, goal, attachments and slash results. */}
      <div className="hbs-composer-editor">
      {Boolean(values.cornerOn) && <div className="hbs-composer-corner" style={{
        "zIndex": "6",
        "display": "flex",
        "alignItems": "center",
        "gap": "2px",
        "opacity": values.cornerOp,
        "pointerEvents": values.cornerPE,
        "transition": "opacity 120ms ease"
      } as CSSProperties}>
        {Boolean(values.bigOn) && <>
          <button type="button" aria-label={values.prevLabel as React.AriaAttributes["aria-label"]} data-hbs-tooltip={values.prevLabel} onClick={values.onPrevClick} className={["hbs-composer-1"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "22px",
            "height": "22px",
            "borderRadius": "7px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-faint)"
          } as CSSProperties}>
            {Boolean(values.prevOff) && <>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </>}
            {Boolean(values.prevOn) && <>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z" />
                <path d="m15 5 4 4" />
              </svg>
            </>}
          </button>
        </>}
        <button type="button" aria-label={values.bigLabel as React.AriaAttributes["aria-label"]} data-hbs-tooltip={values.bigLabel} data-hbs-tooltip-shortcut={values.bigOn && !values.prevOn ? "Esc" : undefined} onClick={values.onBigClick} className={["hbs-composer-2"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "22px",
          "height": "22px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-faint)"
        } as CSSProperties}>
          {Boolean(values.bigOff) && <>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 3h6v6" />
              <path d="M9 21H3v-6" />
              <path d="M21 3l-7 7" />
              <path d="M3 21l7-7" />
            </svg>
          </>}
          {Boolean(values.bigOn) && <>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 14h6v6" />
              <path d="M20 10h-6V4" />
              <path d="M14 10l7-7" />
              <path d="M3 21l7-7" />
            </svg>
          </>}
        </button>
      </div>}
      {Boolean(values.taOn) && <div className={values.leadingCommandPill ? 'hbs-command-input' : undefined} style={values.leadingCommandPill ? undefined : { display: 'contents' }}>
        {values.leadingCommandPill && <span
          className="hbs-leading-command"
          title={values.leadingCommandPill.title}
          onMouseDown={values.leadingCommandPill.onClick ? (event) => {
            event.preventDefault();
            values.leadingCommandPill?.onClick?.();
          } : undefined}
        >
          {values.leadingCommandPill.id === 'skill' ? <BookOpen size={14} /> : values.leadingCommandPill.id === 'goal' ? <Target size={14} /> : <ChevronsDownUp size={14} />}
          <span>{values.leadingCommandPill.label}</span>
        </span>}
        <textarea ref={values.taRef as React.ComponentProps<"textarea">["ref"]} rows={1} placeholder={values.placeholder as React.ComponentProps<"textarea">["placeholder"]} value={values.value as React.ComponentProps<"textarea">["value"]} disabled={values.blocked as React.ComponentProps<"textarea">["disabled"]} aria-disabled={values.blocked as React.AriaAttributes["aria-disabled"]} onChange={values.onInput} onKeyDown={values.onKey} onFocus={values.onFocus} onBlur={values.onBlur} onPaste={values.onPasteFn} onDragOver={values.onDragOverFn} onDrop={values.onDropFn} style={{
          "display": "block",
          "width": "100%",
          "height": values.taH,
          "fieldSizing": "content",
          "minHeight": values.taMinH,
          "maxHeight": values.taMaxH,
          "resize": "none",
          "border": "none",
          "outline": "none",
          "background": "transparent",
          "padding": "13px " + (values.taPadR ?? '') + " 4px " + (values.leadingCommandPill ? "2px" : "16px"),
          "fontSize": "var(--hbs-user-content-font-size, 13.5px)",
          "lineHeight": "1.6",
          "color": "var(--text-primary)",
          "fontFamily": "var(--hbs-content-font-family, inherit)",
          "fontWeight": "var(--hbs-content-font-weight, 400)",
          "overflowY": "auto"
        } as CSSProperties} />
      </div>}
      {Boolean(values.previewOn) && <>
        <div className="hbs-composer-preview" style={{
          "height": values.taMinH,
          "overflowY": "auto",
          "fontFamily": "var(--hbs-content-font-family, inherit)",
          "fontSize": "var(--hbs-content-font-size, 14px)",
          "fontWeight": "var(--hbs-content-font-weight, 400)",
          "lineHeight": "1.85",
          "color": "var(--text-primary)"
        } as CSSProperties}>
          {Boolean(values.prevEmpty) && <>
            <div style={{
              "padding": "13px 16px",
              "fontSize": "12px",
              "color": "var(--text-faint)"
            } as CSSProperties}>
              {uiText("没有内容可预览")}
            </div>
          </>}
          {Boolean(values.prevHas) && <>
            <div className="sc-host" data-sc-name="鸿宝书 块渲染">
              {slots.Blocks?.({
                "blocks": values.previewBlocks,
                "docTitle": "",
                "meta": "",
                "pad": "10px 36px 14px 16px",
                "width": "none",
                "font": "inherit",
                "onToast": values.onToastFn
              })}
            </div>
          </>}
        </div>
      </>}
      </div>
      <div className="hbs-composer-footer" style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "4px",
        "padding": "4px 8px 8px"
      } as CSSProperties}>
        {(values.micState === 'recording' || values.micState === 'transcribing') ? <>
          <button
            type="button"
            aria-label={uiText("取消录音")}
            data-hbs-tooltip={uiText("取消录音")}
            onClick={values.onMicCancel}
            className={["hbs-composer-14"].filter(Boolean).join(' ')}
            style={{
              "flex": "none",
              "width": "28px",
              "height": "28px",
              "borderRadius": "999px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-secondary)",
              "background": "var(--surface-2)",
            } as CSSProperties}
          >
            <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
          <div
            role="status"
            aria-label={values.micState === 'transcribing' ? uiText("正在识别语音…") : uiText("语音输入")}
            style={{
              "flex": "1 1 0",
              "minWidth": "0",
              "height": "28px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "gap": "3px",
              "padding": "0 8px",
              "overflow": "hidden",
            } as CSSProperties}
          >
            {values.micState === 'transcribing' ? (
              <span style={{ fontSize: "12px", color: "var(--text-tertiary)", whiteSpace: "nowrap" }}>
                {uiText("正在识别语音…")}
              </span>
            ) : (
              (values.micLevels && values.micLevels.length > 0
                ? values.micLevels
                : Array.from({ length: 28 }, () => 0)
              ).map((lvl, idx) => {
                const clamped = Math.max(0, Math.min(1, Number(lvl) || 0))
                const barH = Math.max(3, Math.round(3 + clamped * 19))
                return (
                  <span
                    key={idx}
                    aria-hidden="true"
                    style={{
                      "flex": "0 0 2px",
                      "width": "2px",
                      "height": `${barH}px`,
                      "borderRadius": "999px",
                      "background": clamped > 0.06 ? "var(--text-primary)" : "var(--text-faint)",
                      "opacity": clamped > 0.06 ? 0.85 : 0.45,
                      "transition": "height 65ms ease-out",
                    } as CSSProperties}
                  />
                )
              })
            )}
          </div>
          <button
            type="button"
            aria-label={values.micState === 'transcribing' ? uiText("结束等待，保留已识别文字") : uiText("结束录音并识别")}
            data-hbs-tooltip={values.micState === 'transcribing' ? uiText("结束等待，保留已识别文字") : uiText("结束录音并识别")}
            onClick={values.onMic}
            className={["hbs-composer-15"].filter(Boolean).join(' ')}
            style={{
              "flex": "none",
              "width": "30px",
              "height": "30px",
              "borderRadius": "999px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "background": "var(--surface-2)",
              "border": "1px solid var(--border-strong)",
              "color": "var(--text-primary)",
            } as CSSProperties}
          >
            <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          </button>
          <button
            type="button"
            aria-label={uiText("发送原始听写")}
            data-hbs-tooltip={uiText("发送原始听写")}
            disabled={values.micState === 'transcribing'}
            onClick={values.onMicSend}
            className={["hbs-composer-16"].filter(Boolean).join(' ')}
            style={{
              "flex": "none",
              "width": "30px",
              "height": "30px",
              "borderRadius": "999px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": values.micState === 'transcribing' ? "wait" : "pointer",
              "background": "var(--composer-send-bg, var(--accent))",
              "color": "var(--composer-send-contrast, var(--accent-contrast))",
              "border": "var(--composer-send-border, none)",
              "boxShadow": "var(--composer-send-shadow, 0 3px 10px var(--composer-send-glow, var(--accent-glow)))",
              "transition": "background 150ms ease",
              "--hbs-composer-16-background": "var(--composer-send-hover, var(--accent-hover))",
            } as CSSProperties}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 19V5" />
              <path d="m5 12 7-7 7 7" />
            </svg>
          </button>
        </> : <>
        <div className="hbs-composer-footer-left" style={{
          "flex": "1 0 auto",
          "minWidth": "0",
          "display": "flex",
          "alignItems": "center",
          "gap": "4px",
          "overflowX": "auto",
          "overflowY": "hidden"
        } as CSSProperties}>
          <button ref={values.plusRef as React.ComponentProps<"button">["ref"]} type="button" aria-label={uiText("添加到这条消息")} data-hbs-tooltip={values.plusOpen ? undefined : uiText("添加到这条消息")} aria-expanded={values.plusOpen as React.AriaAttributes["aria-expanded"]} onClick={values.onPlus} className={["hbs-composer-11"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "28px",
            "height": "28px",
            "borderRadius": "8px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)",
            "background": values.plusBg
          } as CSSProperties}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="M5 12h14" />
              <path d="M12 5v14" />
            </svg>
          </button>
          {(values.leftChips ?? []).map((ch, index9) => <Fragment key={index9}>
            <button type="button" data-composer-chip={ch?.id} data-hbs-tooltip={ch?.expanded ? undefined : typeof ch?.label === 'string' && ch.label ? ch.label : ch?.aria} aria-label={ch?.aria as React.AriaAttributes["aria-label"]} aria-expanded={ch?.expanded as React.AriaAttributes["aria-expanded"]} onClick={ch?.click} className={["hbs-composer-12"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "height": "28px",
              "padding": "0 9px",
              "borderRadius": "8px",
              "display": "flex",
              "alignItems": "center",
              "gap": "5px",
              "whiteSpace": "nowrap",
              "cursor": "pointer",
              "color": ch?.color,
              "fontSize": "12px",
              "background": ch?.bg
            } as CSSProperties}>
              {Boolean(ch?.hasRing) && <ComposerRingIcon ring={ch?.ring} segments={ch?.ringSegments} />}
              {Boolean(ch?.hasIcon) && <>
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d={ch?.p1 as React.ComponentProps<"path">["d"]} />
                  <path d={ch?.p2 as React.ComponentProps<"path">["d"]} />
                </svg>
              </>}
              {Boolean(ch?.hasLabel) && <>
                <span>
                  {ch?.label}
                </span>
                <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </>}
            </button>
          </Fragment>)}
        </div>
        {(values.rightChips ?? []).map((ch, index10) => <Fragment key={index10}>
          <button type="button" data-composer-chip={ch?.id} data-model-selection-needed={ch?.needsSelection || undefined} data-hbs-tooltip={ch?.expanded ? undefined : typeof ch?.label === 'string' && ch.label ? ch.label : ch?.aria} aria-label={ch?.aria as React.AriaAttributes["aria-label"]} aria-expanded={ch?.expanded as React.AriaAttributes["aria-expanded"]} onClick={ch?.click} className={["hbs-composer-13"].filter(Boolean).join(' ')} style={{
            "flex": ch?.id === 'model' ? "0 1 auto" : "none",
            "minWidth": ch?.id === 'model' ? "28px" : undefined,
            "height": "28px",
            "padding": "0 " + (ch?.padX ?? ''),
            "borderRadius": "8px",
            "display": "flex",
            "alignItems": "center",
            "gap": "5px",
            "whiteSpace": "nowrap",
            "cursor": "pointer",
            "color": ch?.color,
            "fontSize": "12px",
            "background": ch?.bg
          } as CSSProperties}>
            {ch?.id === 'model' && <Cpu className="hbs-composer-model-icon" size={15} strokeWidth={1.6} aria-hidden="true" />}
            {Boolean(ch?.hasRing) && <ComposerRingIcon ring={ch?.ring} segments={ch?.ringSegments} />}
            {Boolean(ch?.hasIcon) && <>
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d={ch?.p1 as React.ComponentProps<"path">["d"]} />
                <path d={ch?.p2 as React.ComponentProps<"path">["d"]} />
              </svg>
            </>}
            {Boolean(ch?.hasLabel) && <>
              <span>
                {ch?.label}
              </span>
              <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </>}
          </button>
        </Fragment>)}
        <span className="hbs-composer-widget-controls">{slots.ComposerWidgets}</span>
        <span className="hbs-composer-extra-controls">{slots.ModelControls}</span>
        {slots.PredictionTrigger}
        {Boolean(values.showMic) && <>
          <button
            type="button"
            aria-label={uiText("语音输入")}
            data-hbs-tooltip={uiText("语音输入")}
            onClick={values.onMic}
            className={["hbs-composer-14"].filter(Boolean).join(' ')}
            style={{
              "flex": "none",
              "width": "28px",
              "height": "28px",
              "borderRadius": "999px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)",
              "background": "transparent",
            } as CSSProperties}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" y1="19" x2="12" y2="22" />
            </svg>
          </button>
        </>}
        {Boolean(values.generating) && <>
          <button type="button" aria-label={uiText("停止生成")} data-hbs-tooltip={uiText("停止生成")} onClick={values.onStop} className={["hbs-composer-15"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "30px",
            "height": "30px",
            "borderRadius": "999px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "background": "var(--surface-elevated)",
            "border": "1px solid var(--border-strong)",
            "color": "var(--text-primary)"
          } as CSSProperties}>
            <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          </button>
        </>}
        {Boolean(values.notGenerating) && (Boolean(values.showLiveCall) && !values.hasContent ? (
          <button
            type="button"
            aria-label={uiText("实时语音通话")}
            aria-expanded={values.liveCallExpanded}
            data-hbs-tooltip={values.liveCallExpanded ? undefined : uiText("实时语音通话")}
            onClick={values.onLiveCall}
            className={["hbs-composer-16"].filter(Boolean).join(' ')}
            style={{
              "flex": "none",
              "width": "30px",
              "height": "30px",
              "borderRadius": "999px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "background": "var(--composer-send-bg, var(--accent))",
              "color": "var(--composer-send-contrast, var(--accent-contrast))",
              "border": "var(--composer-send-border, none)",
              "boxShadow": "var(--composer-send-shadow, 0 3px 10px var(--composer-send-glow, var(--accent-glow)))",
              "transition": "background 150ms ease",
              "--hbs-composer-16-background": "var(--composer-send-hover, var(--accent-hover))",
            } as CSSProperties}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 10v3" />
              <path d="M6 6v11" />
              <path d="M10 3v18" />
              <path d="M14 8v7" />
              <path d="M18 5v13" />
              <path d="M22 10v3" />
            </svg>
          </button>
        ) : (
          <button type="button" aria-label={values.sendLabel ?? uiText("发送")} aria-description={values.sendUnavailableReason} data-hbs-tooltip={values.sendUnavailableReason ?? values.sendLabel ?? uiText("发送")} data-hbs-tooltip-shortcut={values.sendUnavailableReason ? undefined : "Ctrl+Enter"} disabled={values.sendDisabled} onClick={values.onSend} className={["hbs-composer-16"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "30px",
            "height": "30px",
            "borderRadius": "999px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "background": values.sendBg,
            "color": "var(--composer-send-contrast, var(--accent-contrast))",
            "border": values.sendDisabled ? "none" : "var(--composer-send-border, none)",
            "boxShadow": values.sendShadow,
            "transition": "background 150ms ease",
            "--hbs-composer-16-background": values.sendHoverBg
          } as CSSProperties}>
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d={values.queueSend ? 'M3 6h13M3 12h9M3 18h13' : 'M12 19V5'} />
              <path d={values.queueSend ? 'm17 15 3 3-3 3' : 'm5 12 7-7 7 7'} />
            </svg>
          </button>
        ))}
        </>}
      </div>
      {Boolean(values.plusOpen) && <>
        <AnchoredPopup ref={values.menuRef as React.ComponentProps<"div">["ref"]} data-screen-label="添加菜单" role="menu" style={{
          "position": "absolute",
          "left": "8px",
          "bottom": "calc(100% + 6px)",
          "width": "220px",
          "background": "var(--surface-elevated)",
          "borderRadius": "12px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-pop)",
          "padding": "5px",
          "zIndex": "76"
        } as CSSProperties}>
          {Boolean(values.plRoot) && <>
            <div style={{
              "padding": "6px 9px 4px",
              "fontSize": "11px",
              "color": "var(--text-faint)"
            } as CSSProperties}>
              {uiText("添加")}
            </div>
            {(values.plusAdds ?? []).map((pa, index11) => <Fragment key={index11}>
              <button type="button" role="menuitem" onClick={pa?.click} className={["hbs-composer-17"].filter(Boolean).join(' ')} style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "9px",
                "width": "100%",
                "height": "28px",
                "padding": "0 9px",
                "borderRadius": "7px",
                "cursor": "pointer",
                "fontSize": "12.5px",
                "color": "var(--text-primary)",
                "textAlign": "left"
              } as CSSProperties}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d={pa?.p1 as React.ComponentProps<"path">["d"]} />
                  <path d={pa?.p2 as React.ComponentProps<"path">["d"]} />
                </svg>
                <span style={{
                  "flex": "1",
                  "minWidth": "0",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {pa?.label}
                </span>
                {Boolean(pa?.key) && <>
                  <span style={{
                    "flex": "none",
                    "fontFamily": "'JetBrains Mono',Consolas,monospace",
                    "fontSize": "11px",
                    "color": "var(--text-faint)"
                  } as CSSProperties}>
                    {pa?.key}
                  </span>
                </>}
              </button>
            </Fragment>)}
            {slots.ComposerMenuActions}
            {Boolean(values.plusHasExts) && <>
              <div>
                <div style={{
                  "height": "1px",
                  "background": "var(--border-subtle)",
                  "margin": "5px 6px"
                } as CSSProperties} />
                <div style={{
                  "padding": "4px 9px",
                  "fontSize": "11px",
                  "color": "var(--text-faint)"
                } as CSSProperties}>
                  {uiText("插件")}
                </div>
                <div style={{
                  "maxHeight": "168px",
                  "overflowY": "auto"
                } as CSSProperties}>
                  {(values.plusExts ?? []).map((px, index12) => <Fragment key={index12}>
                    <button type="button" role="menuitem" onClick={px?.click} className={["hbs-composer-18"].filter(Boolean).join(' ')} style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "9px",
                      "width": "100%",
                      "height": "28px",
                      "padding": "0 9px",
                      "borderRadius": "7px",
                      "cursor": "pointer",
                      "textAlign": "left"
                    } as CSSProperties}>
                      <span style={{
                        "flex": "none",
                        "width": "14px",
                        "height": "14px",
                        "borderRadius": "4px",
                        "background": "var(--surface-2)",
                        "display": "flex",
                        "alignItems": "center",
                        "justifyContent": "center",
                        "fontSize": "9px",
                        "color": "var(--text-tertiary)"
                      } as CSSProperties}>
                        {px?.initial}
                      </span>
                      <span style={{
                        "flex": "1",
                        "minWidth": "0",
                        "fontSize": "12.5px",
                        "color": "var(--text-primary)",
                        "overflow": "hidden",
                        "textOverflow": "ellipsis",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {px?.name}
                      </span>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none"
                      } as CSSProperties}>
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                    </button>
                  </Fragment>)}
                </div>
              </div>
            </>}
          </>}
          {Boolean(values.plDrilled) && <>
            <button type="button" onClick={values.plBack} aria-label={uiText("返回")} className={["hbs-composer-19"].filter(Boolean).join(' ')} style={{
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
                {values.plTitle}
              </span>
              <span style={{
                "flex": "none",
                "fontSize": "11px",
                "color": "var(--text-faint)",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {values.plTag}
              </span>
            </button>
            <div style={{
              "height": "1px",
              "background": "var(--border-subtle)",
              "margin": "3px 6px 5px"
            } as CSSProperties} />
            {(values.plItems ?? []).map((pk, index13) => <Fragment key={index13}>
              <button type="button" role="menuitem" onClick={pk?.click} className={["hbs-composer-20"].filter(Boolean).join(' ')} style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "8px",
                "width": "100%",
                "height": "28px",
                "padding": "0 9px",
                "borderRadius": "7px",
                "cursor": "pointer",
                "fontSize": "12.5px",
                "color": "var(--text-primary)",
                "textAlign": "left"
              } as CSSProperties}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d="m9 18 6-12" />
                </svg>
                <span style={{
                  "flex": "1",
                  "minWidth": "0",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {pk?.t}
                </span>
              </button>
            </Fragment>)}
          </>}
        </AnchoredPopup>
      </>}
      </div>
    </div>
  </>;
}
