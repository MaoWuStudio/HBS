// SPDX-License-Identifier: MPL-2.0
import type { UiActionPayload } from '@shared/chat/workbenchMessageProtocol'

type UiProtocolStore = {
  setActiveView: (view: 'chat' | 'plan' | 'diff' | 'files' | 'runtime' | 'agent' | 'settings') => void
  openChatPlanPanel: () => void
  closeChatPlanPanel: () => void
}

export function applyUiProtocolAction(store: UiProtocolStore, message: UiActionPayload): boolean {
  switch (message.action) {
    case 'open_plan_panel':
      store.setActiveView('chat')
      store.openChatPlanPanel()
      return true
    case 'close_plan_panel':
      store.closeChatPlanPanel()
      return true
    case 'open_plan_view':
      store.setActiveView('plan')
      return true
    default:
      return false
  }
}
