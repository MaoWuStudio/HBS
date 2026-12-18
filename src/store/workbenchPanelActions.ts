// SPDX-License-Identifier: MPL-2.0
import type { WorkbenchActions, WorkbenchSurface } from '@/app/workbenchStoreTypes'
import type { WorkbenchStoreSet } from './workbenchStoreRuntime'
import { isBuiltinModuleId } from '@shared/extensions/builtinModules'
import { resolveActiveSessionExecutionWorkspace } from '@/features/sessions/sessionWorkspaceSelectors'
import { clearNewTabSurfaceState, isNewTabWorkbenchSurface } from '@/features/workbench/newTabSurface'

function computeNextWorkbenchTabs(
  currentTabs: readonly WorkbenchSurface[],
  surface: WorkbenchSurface,
  replaceSurface?: WorkbenchSurface,
): WorkbenchSurface[] {
  if (replaceSurface && replaceSurface !== surface) {
    clearNewTabSurfaceState(replaceSurface)
    if (currentTabs.includes(surface)) {
      return currentTabs.filter((tab) => tab !== replaceSurface)
    }
    const replaceIndex = currentTabs.indexOf(replaceSurface)
    if (replaceIndex >= 0) {
      const next = [...currentTabs]
      next[replaceIndex] = surface
      return next
    }
  }
  return currentTabs.includes(surface) ? [...currentTabs] : [...currentTabs, surface]
}

/** Presentation state only; content and execution remain with their surface owners. */
export function createWorkbenchPanelActions(set: WorkbenchStoreSet): Pick<WorkbenchActions,
  | 'openWorkbenchSurface'
  | 'closeWorkbenchSurface'
  | 'setWorkbenchPanelPlacement'
  | 'setWorkbenchPanelOpen'
  | 'setWorkbenchPanelSession'
  | 'setWorkbenchPanelLedgerSession'
  | 'openLedgerDialog'
  | 'closeLedgerDialog'
  | 'setLedgerDialogSession'
  | 'setWorkbenchPanelDockWidth'
  | 'setWorkbenchPanelFloatingBounds'
> {
  return {
    openWorkbenchSurface: (surface, options) => set((state) => {
      if (isBuiltinModuleId(surface) && !state.builtinModules.modules[surface]) return state
      if (surface === 'ledger') {
        const replaceSurface = options?.replaceSurface
        let nextPanel = state.workbenchPanel
        if (replaceSurface && isNewTabWorkbenchSurface(replaceSurface) && state.workbenchPanel.tabs.includes(replaceSurface)) {
          clearNewTabSurfaceState(replaceSurface)
          const tabs = state.workbenchPanel.tabs.filter((tab) => tab !== replaceSurface)
          const index = state.workbenchPanel.tabs.indexOf(replaceSurface)
          const activeSurface = state.workbenchPanel.activeSurface === replaceSurface
            ? tabs[Math.max(0, index - 1)] ?? null
            : state.workbenchPanel.activeSurface
          const expandedSurface = state.workbenchPanel.expandedSurface === replaceSurface
            ? activeSurface
            : state.workbenchPanel.expandedSurface
          nextPanel = {
            ...state.workbenchPanel,
            tabs,
            activeSurface,
            expandedSurface,
            ...(state.workbenchPanel.placement === 'expanded' && !expandedSurface && !activeSurface ? { placement: 'docked' as const } : {}),
          }
        }
        const targetId = options?.sessionId !== undefined && options.sessionId !== state.currentSessionId
          ? options.sessionId
          : null
        return {
          workbenchPanel: {
            ...nextPanel,
            ledgerSessionId: targetId,
          },
          ledgerDialog: {
            open: true,
            scope: 'chat',
            collectionId: null,
            sessionId: targetId,
            primarySessionId: null,
            sideSessionId: null,
            primaryKindLabel: null,
          },
        }
      }
      return {
      activeView: surface === 'help' ? state.activeView : 'chat',
      workbenchPanel: {
        ...state.workbenchPanel,
        ...(surface === 'terminal' && options?.initializeTerminal ? { terminalOpenRequest: {
          id: crypto.randomUUID(), sessionId: state.currentSessionId, workspacePath: resolveActiveSessionExecutionWorkspace(state)?.path || null,
        } } : {}),
        ...(options?.extensionView ? { extensionViews: { ...state.workbenchPanel.extensionViews, [surface]: options.extensionView } } : {}),
        ...(options?.genUiView ? { genUiViews: { ...state.workbenchPanel.genUiViews, [surface]: options.genUiView } } : {}),
        open: true,
        ...(surface === 'help' && options?.path ? { helpDocument: { path: options.path, anchor: options.anchor } } : {}),
        tabs: computeNextWorkbenchTabs(state.workbenchPanel.tabs, surface, options?.replaceSurface),
        activeSurface: surface,
        ...(options?.placement === 'expanded'
          ? { expandedSurface: surface }
          : options?.placement
            ? { expandedSurface: null }
            : options?.replaceSurface && state.workbenchPanel.expandedSurface === options.replaceSurface
              ? { expandedSurface: surface }
              : {}),
        placement: options?.placement ?? state.workbenchPanel.placement,
      },
      ...(options?.path !== undefined && surface === 'files' ? {
        filesWorksurface: {
          selectedPath: options.path,
          workspacePath: options.workspacePath,
          annotationId: options.annotationId,
          ...(options.editor ? { editor: true } : {}),
          ...(options.independentWorkspace ? { independentWorkspace: true } : {}),
          ...(options.directPath ? { directPath: true } : {}),
          ...(options.fallbackWorkspace ? { fallbackWorkspace: options.fallbackWorkspace } : {}),
          source: 'chat' as const,
          openedAt: Date.now(),
          startLine: options.startLine,
          endLine: options.endLine,
        },
      } : {}),
      ...(options?.path !== undefined && surface === 'diff' ? {
        diffWorksurface: { selectedPath: options.path, workspacePath: options.workspacePath, source: 'chat' as const, openedAt: Date.now(), startLine: options.startLine, endLine: options.endLine },
      } : {}),
    }
    }),
    closeWorkbenchSurface: (surface) => set((state) => {
      clearNewTabSurfaceState(surface)
      const tabs = state.workbenchPanel.tabs.filter((tab) => tab !== surface)
      const index = state.workbenchPanel.tabs.indexOf(surface)
      const activeSurface = state.workbenchPanel.activeSurface === surface ? tabs[Math.max(0, index - 1)] ?? null : state.workbenchPanel.activeSurface
      const expandedSurface = state.workbenchPanel.expandedSurface === surface ? activeSurface : state.workbenchPanel.expandedSurface
      const extensionViews = { ...state.workbenchPanel.extensionViews }
      delete extensionViews[surface]
      const genUiViews = { ...state.workbenchPanel.genUiViews }
      delete genUiViews[surface]
      return { workbenchPanel: {
        ...state.workbenchPanel,
        tabs,
        activeSurface, expandedSurface, extensionViews, genUiViews,
        ...(state.workbenchPanel.placement === 'expanded' && !expandedSurface && !activeSurface ? { placement: 'docked' as const } : {}),
      } }
    }),
    setWorkbenchPanelPlacement: (placement) => set((state) => ({ workbenchPanel: { ...state.workbenchPanel, placement, ...(placement === 'expanded' ? { expandedSurface: state.workbenchPanel.activeSurface } : {}) } })),
    setWorkbenchPanelOpen: (open) => set((state) => ({ workbenchPanel: { ...state.workbenchPanel, open } })),
    setWorkbenchPanelSession: (sessionId) => set((state) => ({ workbenchPanel: { ...state.workbenchPanel, sessionId, open: true, activeSurface: 'session', tabs: state.workbenchPanel.tabs.includes('session') ? state.workbenchPanel.tabs : [...state.workbenchPanel.tabs, 'session'] } })),
    setWorkbenchPanelLedgerSession: (ledgerSessionId) => set((state) => ({ workbenchPanel: { ...state.workbenchPanel, ledgerSessionId } })),
    openLedgerDialog: (options) => set((state) => {
      const scope = options?.scope ?? 'chat'
      return {
        ledgerDialog: {
          predictionRequestId: options?.predictionRequestId,
          open: true,
          scope,
          collectionId: options?.collectionId ?? null,
          sessionId: options?.sessionId ?? null,
          primarySessionId: options?.primarySessionId ?? null,
          sideSessionId: options?.sideSessionId ?? null,
          primaryKindLabel: options?.primaryKindLabel ?? null,
        },
        ...(scope === 'chat' && options?.sessionId !== undefined
          ? {
              workbenchPanel: {
                ...state.workbenchPanel,
                ledgerSessionId: options.sessionId,
              },
            }
          : {}),
      }
    }),
    closeLedgerDialog: () => set((state) => ({
      ledgerDialog: { ...state.ledgerDialog, open: false },
    })),
    setLedgerDialogSession: (sessionId) => set((state) => ({
      ledgerDialog: { ...state.ledgerDialog, sessionId, predictionRequestId: undefined },
    })),
    setWorkbenchPanelDockWidth: (dockWidth) => set((state) => ({ workbenchPanel: { ...state.workbenchPanel, dockWidth } })),
    setWorkbenchPanelFloatingBounds: (floatingBounds) => set((state) => ({ workbenchPanel: { ...state.workbenchPanel, floatingBounds } })),
  }
}
