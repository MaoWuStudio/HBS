// SPDX-License-Identifier: MPL-2.0
/**
 * Zustand workbench store composition.
 *
 * State persistence, projection scheduling, and domain actions live in owner-specific modules;
 * this file intentionally remains the stable public import surface.
 */

import { create } from 'zustand'
import type { WorkbenchActions, WorkbenchState } from '@/app/workbenchStoreTypes'
import { createWorkbenchDomainActions } from './workbenchDomainActions'
import { createWorkbenchMessageActions } from './workbenchMessageActions'
import {
  initialState,
} from './workbenchStorePersistence'
import { createWorkbenchPersistenceActions } from './workbenchPersistenceActions'
import { createWorkbenchSessionActions } from './workbenchSessionActions'
import { createWorkbenchStoreRuntime } from './workbenchStoreRuntime'
import { createWorkbenchPanelActions } from './workbenchPanelActions'

export type {
  BackendInfo,
  BackendStatusSnapshot,
  BackendType,
  ChatMessageFocusState,
  ChatWorkspaceActiveAssetState,
  DiffWorksurfaceState,
  ExecEnvironment,
  FilesWorksurfaceState,
  MessageHistoryPageState,
  ModelOption,
  PendingAttachment,
  PlanDocumentFocusState,
  RuntimeCommandEventSnapshot,
  RuntimeMetricSnapshot,
  RuntimeTxnSnapshot,
  SessionFocusState,
  ThinkingDisplayMode,
  ThinkingTier,
  Toast,
  WorkbenchActions,
  WorkbenchState,
  Workspace,
  WorkspaceGitStatus,
} from '@/app/workbenchStoreTypes'

export {
  initialState,
  recoverIncompletePersistedMessages,
  resolveEffectiveWorkspace,
  resolveSelectedModelOption,
} from './workbenchStorePersistence'

export const useWorkbenchStore = create<WorkbenchState & WorkbenchActions>()((set, get) => {
  const runtime = createWorkbenchStoreRuntime(set, get)
  return {
    ...initialState,
    ...createWorkbenchSessionActions(set, get, runtime),
    ...createWorkbenchMessageActions(set, get, runtime),
    ...createWorkbenchDomainActions(set, get, runtime),
    ...createWorkbenchPersistenceActions(set, get, runtime),
    ...createWorkbenchPanelActions(set),
  } as WorkbenchState & WorkbenchActions
})
