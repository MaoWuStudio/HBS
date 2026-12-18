// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus';
import { Fragment, useId, type CSSProperties } from 'react';
import type * as React from 'react';
import './WorkspaceEditorTemplate.css';
const workspaceTabs = { general: '常规', context: '上下文', tool: '工具', skill: '技能', mcp: 'MCP' } as const;
export type WorkspaceEditorTab = keyof typeof workspaceTabs;
const tabKeys = Object.keys(workspaceTabs) as WorkspaceEditorTab[];
export type WorkspaceEditorTemplateValues = {
  "wsEditOpen"?: boolean;
  "wsEditBusy"?: boolean;
  wsEditTab?: WorkspaceEditorTab;
  wsEditTabChange?: (tab: WorkspaceEditorTab) => void;
  wsEditDirty?: boolean;
  wsEditSaveDisabled?: boolean;
  "wsEditCancel"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsEditTitle"?: React.ReactNode;
  "wsEditName"?: string | number;
  "wsEditNameInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsEditNamePh"?: string | number;
  "wsEditRows"?: readonly {
    "p"?: React.ReactNode;
    "remove"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "wsEditEmpty"?: boolean;
  "wsEditAdd"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsEditDragActive"?: boolean;
  "wsEditDragOver"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "wsEditDragLeave"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "wsEditDrop"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "wsEditDropFiles"?: (files: readonly File[]) => void;
  "wsEditSave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsEditSaveLabel"?: React.ReactNode;
};
export interface WorkspaceEditorTemplateSlots {
  Sidebar?: React.ReactNode;
  Settings?: React.ReactNode;
  Panels?: Partial<Record<Exclude<WorkspaceEditorTab, 'general'>, React.ReactNode>>;
}
export function WorkspaceEditorTemplate({
  values,
  slots = {}
}: {
  values: WorkspaceEditorTemplateValues;
  slots?: WorkspaceEditorTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const modal = usePrototypeModalFocus(Boolean(values.wsEditOpen));
  const hasSidebar = Boolean(slots.Sidebar);
  const id = useId();
  const activeTab = values.wsEditTab ?? 'general';
  const hasTabs = Boolean(values.wsEditTabChange);
  const panelAttrs = (key: WorkspaceEditorTab) => hasTabs ? {
    role: 'tabpanel', id: id + '-panel-' + key, 'aria-labelledby': id + '-tab-' + key, hidden: activeTab !== key,
  } : {};
  const moveTab = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabKeys.length - 1
      : event.key === 'ArrowRight' ? (index + 1) % tabKeys.length
      : event.key === 'ArrowLeft' ? (index + tabKeys.length - 1) % tabKeys.length : undefined;
    if (next === undefined) return;
    event.preventDefault();
    values.wsEditTabChange?.(tabKeys[next]!);
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };
  return <>
    {Boolean(values.wsEditOpen) && <>
      <div aria-hidden="true" onClick={values.wsEditCancel} className="hbs-workspaceeditor-backdrop" />
      <div ref={modal.rootRef} onKeyDownCapture={modal.onKeyDownCapture} onKeyDown={modal.onKeyDown} onDragOver={values.wsEditDragOver ?? (values.wsEditDropFiles ? (event) => {
        if (!Array.from(event.dataTransfer?.types ?? []).includes('Files') && !(event.dataTransfer?.files?.length)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      } : undefined)} onDragLeave={values.wsEditDragLeave} onDrop={values.wsEditDrop ?? (values.wsEditDropFiles ? (event) => {
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        values.wsEditDropFiles?.(files);
      } : undefined)} tabIndex={-1} data-hbs-modal="workspace" data-has-sidebar={hasSidebar ? '1' : undefined} data-has-settings={slots.Settings ? '1' : undefined} data-drag-active={values.wsEditDragActive ? '1' : undefined} aria-modal="true" data-screen-label="工作区设置" role="dialog" aria-label={typeof values.wsEditTitle === 'string' ? values.wsEditTitle : uiText("工作区设置")} className="hbs-workspaceeditor-dialog">
        <div className="hbs-workspaceeditor-shell" data-has-sidebar={hasSidebar ? '1' : undefined}>
          {hasSidebar && (
            <aside className="hbs-workspaceeditor-sidebar">
              {slots.Sidebar}
            </aside>
          )}
          <div className="hbs-workspaceeditor-main">
            <div className="hbs-workspaceeditor-header">
          {hasTabs ? <div role="tablist" aria-label={uiText('工作区设置')} className="hbs-workspaceeditor-tabs">
            {tabKeys.map((key, index) => (
              <button key={key} type="button" role="tab" id={id + '-tab-' + key}
                aria-selected={activeTab === key} aria-controls={id + '-panel-' + key} tabIndex={activeTab === key ? 0 : -1}
                onKeyDown={event => moveTab(event, index)} onClick={() => values.wsEditTabChange?.(key)}>
                {uiText(workspaceTabs[key])}
              </button>
            ))}
          </div> : <span className="hbs-workspaceeditor-title">{values.wsEditTitle}</span>}
          <button ref={modal.closeRef} type="button" disabled={values.wsEditBusy} aria-label={uiText("关闭")} data-hbs-tooltip={uiText("关闭")} onClick={values.wsEditCancel} className="hbs-workspaceeditor-close hbs-workspaceeditor-1">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
        <div className="hbs-workspaceeditor-body" {...panelAttrs('general')} data-empty-roots={values.wsEditEmpty && !slots.Settings ? '1' : undefined}>
          <div className="hbs-workspaceeditor-name-box">
            <div className="hbs-workspaceeditor-name-icon" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
              </svg>
            </div>
            <input readOnly={values.wsEditBusy} value={values.wsEditName as React.ComponentProps<"input">["value"]} onChange={values.wsEditNameInput} placeholder={values.wsEditNamePh as React.ComponentProps<"input">["placeholder"]} aria-label={uiText("工作区名称")} className="hbs-workspaceeditor-name-input" />
          </div>
          <div className="hbs-workspaceeditor-paths-section">
            <div className="hbs-workspaceeditor-paths-heading">
              <span className="hbs-workspaceeditor-paths-label">
                {uiText("工作区路径")}
              </span>
            </div>
            {Boolean(values.wsEditEmpty) ? (
              <button
                type="button"
                disabled={values.wsEditBusy}
                aria-label={uiText("添加文件夹")}
                onClick={values.wsEditAdd}
                data-drag-active={values.wsEditDragActive ? '1' : undefined}
                className="hbs-workspaceeditor-empty-dropzone"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="hbs-workspaceeditor-empty-icon">
                  <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                  <path d="M12 11v6" />
                  <path d="M9 14h6" />
                </svg>
                <span className="hbs-workspaceeditor-empty-title">
                  {values.wsEditDragActive ? uiText("松开添加文件夹到此工作区") : uiText("添加文件夹")}
                </span>
                <span className="hbs-workspaceeditor-empty-sub">
                  {uiText("添加鸿宝书可以读取与编辑的文件夹")}
                </span>
              </button>
            ) : (
              <div className="hbs-workspaceeditor-paths-card" data-drag-active={values.wsEditDragActive ? '1' : undefined}>
                {(values.wsEditRows ?? []).map((wr, index0) => <Fragment key={index0}>
                  <div className="hbs-workspaceeditor-path-row">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ "flex": "none" } as CSSProperties}>
                      <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                    </svg>
                    <span className="hbs-workspaceeditor-path-text" data-hbs-tooltip={typeof wr.p === 'string' ? wr.p : undefined}>
                      {wr?.p}
                    </span>
                    <button type="button" disabled={values.wsEditBusy} aria-label={uiText("移除此路径")} data-hbs-tooltip={uiText("移除此路径")} onClick={wr?.remove} className="hbs-workspaceeditor-path-remove hbs-workspaceeditor-2">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                        <path d="M18 6 6 18" />
                        <path d="m6 6 12 12" />
                      </svg>
                    </button>
                  </div>
                </Fragment>)}
                <button type="button" disabled={values.wsEditBusy} onClick={values.wsEditAdd} className="hbs-workspaceeditor-add-row hbs-workspaceeditor-3" data-drag-active={values.wsEditDragActive ? '1' : undefined}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ "flex": "none" } as CSSProperties}>
                    <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                    <path d="M12 11v6" />
                    <path d="M9 14h6" />
                  </svg>
                  <span className="hbs-workspaceeditor-add-label">
                    {values.wsEditDragActive ? uiText("松开添加文件夹到此工作区") : uiText("添加文件夹")}
                  </span>
                </button>
              </div>
            )}
          </div>
          {slots.Settings}
        </div>
        {hasTabs && tabKeys.map(key => key === 'general' ? null : (
          <div key={key} className="hbs-workspaceeditor-body" {...panelAttrs(key)}>{slots.Panels?.[key]}</div>
        ))}
        <div className="hbs-workspaceeditor-footer">
          {values.wsEditDirty && <span role="status" className="hbs-workspaceeditor-dirty">{uiText('未保存')}</span>}
          <button type="button" disabled={values.wsEditBusy} onClick={values.wsEditCancel} className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-cancel hbs-workspaceeditor-4">
            {uiText("取消")}
          </button>
          <button type="button" disabled={values.wsEditBusy || values.wsEditSaveDisabled} onClick={values.wsEditSave} className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-save hbs-workspaceeditor-5">
            {values.wsEditSaveLabel}
          </button>
        </div>
          </div>
        </div>
      </div>
    </>}
  </>;
}
