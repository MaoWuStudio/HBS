// SPDX-License-Identifier: MPL-2.0
import { StrictMode, useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'

import {
  HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME,
  type HbsPermissionConfirmationBridge,
  type HbsPermissionConfirmationPrompt,
} from '@shared/permissions/permissionConfirmation'
import { PermissionConfirmationDialog } from './PermissionConfirmationDialog'
import '@/styles/variables.css'

declare global {
  interface Window {
    readonly [HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME]?: HbsPermissionConfirmationBridge
  }
}

function reportUnavailable() {
  const bridge = window[HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME]
  if (!bridge) window.close()
  else void bridge.reportUnavailable().catch(() => window.close())
}

/**
 * Main 管理的授权窗口入口。它只加载权限确认界面：不加载应用状态、聊天、
 * 插件或编辑器。提示正文全部来自 Main，页面不自行组织授权文案。
 */
function PermissionConfirmationApp() {
  const [prompt, setPrompt] = useState<Readonly<HbsPermissionConfirmationPrompt> | null>(null)

  useEffect(() => {
    let active = true
    const bridge = window[HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME]
    if (!bridge) {
      window.close()
      return
    }
    void bridge.readPrompt()
      .then((result) => {
        if (!active) return
        if (!result.ok) reportUnavailable()
        else setPrompt(result.prompt)
      })
      .catch(() => { if (active) reportUnavailable() })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!prompt) return
    document.documentElement.dataset.hbsTheme = prompt.theme
    if (prompt.locale) document.documentElement.lang = prompt.locale
    if (prompt.windowTitle) document.title = prompt.windowTitle
  }, [prompt])

  // 卡片已经挂上：让 Main 显示窗口，用户不会先看到一层空的遮挡。
  useEffect(() => {
    const bridge = window[HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME]
    if (!prompt || !bridge) return
    void bridge.reportReady(prompt.requestId).catch(reportUnavailable)
  }, [prompt])

  const respond = useCallback((decision: 'confirm' | 'cancel', rememberFullAccess: boolean) => {
    const bridge = window[HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME]
    if (!prompt || !bridge) {
      reportUnavailable()
      return
    }
    // 回答之后由 Main 关闭窗口。两边都去关会打乱模态窗口的销毁顺序：Windows 会把激活权
    // 交给 Z 序里的下一个窗口，主窗口就掉到别的应用后面去了。通信失败交给 Main 兜底。
    void bridge
      .respond({ requestId: prompt.requestId, decision, rememberFullAccess })
      .catch(reportUnavailable)
  }, [prompt])

  return prompt
    ? <PermissionConfirmationDialog prompt={prompt} onRespond={respond} />
    : null
}

const container = document.getElementById('permission-confirmation-root')
if (container) {
  createRoot(container).render(<StrictMode><PermissionConfirmationApp /></StrictMode>)
}
