// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ShellTemplate.css';
export type ShellTemplateValues = {
  "rootClass"?: string;
  "sbSeamChatOn"?: boolean;
  "sbResizeStart"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sbResizeReset"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sbSeamChatEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sbSeamChatLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sbSeamChatLine"?: string | number;
  "sbSeamChatTip"?: boolean;
  "sbSeamKnowOn"?: boolean;
  "sbSeamKnowEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sbSeamKnowLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sbSeamKnowLine"?: string | number;
  "sbSeamKnowTip"?: boolean;
  "isSurfaceView"?: boolean;
  "isDocked"?: boolean;
  "sidebarSide"?: 'left' | 'right';
  "dockSide"?: 'right' | 'bottom';
};
export interface ShellTemplateSlots {
  TitleBar?: React.ReactNode;
  ActivityBar?: React.ReactNode;
  ChatSidebar?: React.ReactNode;
  ChatSurface?: React.ReactNode;
  ConfigurationSidebar?: React.ReactNode;
  MainSurface?: React.ReactNode;
  ExpandedSurface?: React.ReactNode;
  WorkbenchDock?: React.ReactNode;
  FloatingPanel?: React.ReactNode;
  Overlays?: React.ReactNode;
}
export function ShellTemplate({
  values,
  slots = {}
}: {
  values: ShellTemplateValues;
  slots?: ShellTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const isRightSidebar = values.sidebarSide === 'right';
  const isBottomDock = values.dockSide === 'bottom';
  const seamTooltipOffset: CSSProperties = isRightSidebar ? { right: '16px' } : { left: '16px' };

  const chatSeam = Boolean(values.sbSeamChatOn) ? (
    <div data-hbs-resize-handle="sidebar" onMouseDown={values.sbResizeStart} onDoubleClick={values.sbResizeReset} onMouseEnter={values.sbSeamChatEnter} onMouseLeave={values.sbSeamChatLeave} style={{
      "position": "relative",
      "flex": "none",
      "width": "10px",
      "margin": "0 -5px 0 -5px",
      "cursor": "col-resize",
      "zIndex": "20"
    } as CSSProperties}>
      <div style={{
        "position": "absolute",
        "left": "4px",
        "top": "50%",
        "transform": "translateY(-50%)",
        "width": "3px",
        "height": "52px",
        "borderRadius": "2px",
        "background": values.sbSeamChatLine,
        "transition": "background 120ms ease"
      } as CSSProperties} />
      {Boolean(values.sbSeamChatTip) && <>
        <div style={{
          "position": "absolute",
          ...seamTooltipOffset,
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
        } as CSSProperties}>
          {uiText("调整宽度")}
        </div>
      </>}
    </div>
  ) : null;

  const knowSeam = Boolean(values.sbSeamKnowOn) ? (
    <div data-hbs-resize-handle="sidebar" onMouseDown={values.sbResizeStart} onDoubleClick={values.sbResizeReset} onMouseEnter={values.sbSeamKnowEnter} onMouseLeave={values.sbSeamKnowLeave} style={{
      "position": "relative",
      "flex": "none",
      "width": "10px",
      "margin": "0 -5px 0 -5px",
      "cursor": "col-resize",
      "zIndex": "20"
    } as CSSProperties}>
      <div style={{
        "position": "absolute",
        "left": "4px",
        "top": "50%",
        "transform": "translateY(-50%)",
        "width": "3px",
        "height": "52px",
        "borderRadius": "2px",
        "background": values.sbSeamKnowLine,
        "transition": "background 120ms ease"
      } as CSSProperties} />
      {Boolean(values.sbSeamKnowTip) && <>
        <div style={{
          "position": "absolute",
          ...seamTooltipOffset,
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
        } as CSSProperties}>
          {uiText("调整宽度")}
        </div>
      </>}
    </div>
  ) : null;

  const primaryStage = (
    <>
      {slots.ChatSurface}
      {slots.MainSurface}
      {Boolean(values.isSurfaceView) && <>
        {slots.ExpandedSurface}
      </>}
    </>
  );

  const stageAndDock = isBottomDock ? (
    <div className="hbs-shell-stage-column" style={{
      "flex": "1",
      "minWidth": "0",
      "minHeight": "0",
      "display": "flex",
      "flexDirection": "column"
    } as CSSProperties}>
      <div style={{
        "flex": "1",
        "minWidth": "0",
        "minHeight": "0",
        "display": "flex"
      } as CSSProperties}>
        {primaryStage}
      </div>
      {Boolean(values.isDocked) && <>
        {slots.WorkbenchDock}
      </>}
    </div>
  ) : (
    <>
      {primaryStage}
      {Boolean(values.isDocked) && <>
        {slots.WorkbenchDock}
      </>}
    </>
  );

  const workspaceNode = (
    <div
      className="hbs-shell-workspace"
      data-sidebar-side={isRightSidebar ? 'right' : 'left'}
      data-dock-side={isBottomDock ? 'bottom' : 'right'}
    >
      {isRightSidebar ? (
        <>
          {stageAndDock}
          {chatSeam}
          {slots.ChatSidebar}
          {knowSeam}
          {slots.ConfigurationSidebar}
        </>
      ) : (
        <>
          {slots.ChatSidebar}
          {chatSeam}
          { isBottomDock ? null : slots.ChatSurface }
          {slots.ConfigurationSidebar}
          {knowSeam}
          {isBottomDock ? stageAndDock : (
            <>
              {slots.MainSurface}
              {Boolean(values.isSurfaceView) && <>
                {slots.ExpandedSurface}
              </>}
              {Boolean(values.isDocked) && <>
                {slots.WorkbenchDock}
              </>}
            </>
          )}
        </>
      )}
    </div>
  );

  return <>
    <div data-screen-label="鸿宝书 全功能工作台" className={[values.rootClass].filter(Boolean).join(' ')} style={{
      "width": "100%",
      "height": "100vh",
      "minHeight": "0",
      "display": "flex",
      "flexDirection": "column",
      "fontFamily": "var(--font-family, 'Inter','Segoe UI','PingFang SC','Microsoft YaHei',-apple-system,sans-serif)",
      "color": "var(--text-primary)",
      "fontSize": "calc(13px * var(--ui-scale, 1))",
      "fontWeight": "var(--hbs-ui-font-weight, 400)",
      "overflow": "hidden"
    } as CSSProperties}>
      {slots.TitleBar}
      <div style={{
        "flex": "1",
        "display": "flex",
        "minHeight": "0"
      } as CSSProperties}>
        {isRightSidebar ? (
          <>
            {workspaceNode}
            {slots.ActivityBar}
          </>
        ) : (
          <>
            {slots.ActivityBar}
            {workspaceNode}
          </>
        )}
      </div>
      {slots.FloatingPanel}
      {slots.Overlays}
    </div>
  </>;
}
