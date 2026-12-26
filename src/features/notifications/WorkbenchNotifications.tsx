// SPDX-License-Identifier: MPL-2.0
import { extensionAppPath } from '@/features/extensions/ExtensionRegistry'
import { openSecretary } from '@/features/extensions/extensionWorkbenchViews'
import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'

export function WorkbenchNotifications() {
  const uiText = usePrototypeText()
  const uiTextRef = useRef(uiText)
  uiTextRef.current = uiText
  const actions = useHbsSessionActions()
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const navigate = useNavigate()
  const location = useLocation()
  const locationKey = useRef(location.key)
  locationKey.current = location.key
  useEffect(() => {
    let epoch = 0
    const stopOpen = window.workbench?.onNotificationOpenSession?.((event) => {
      const request = ++epoch
      const originalLocation = locationKey.current
      if (event.pluginId && event.appId) {
        navigate(extensionAppPath(event.pluginId, event.appId), { state: { hbsSessionId: event.sessionId } })
        return
      }
      if (useWorkbenchStore.getState().sessions.find(item => item.id === event.sessionId)?.sessionKind === 'secretary') {
        void openSecretary(path => { if (request === epoch && locationKey.current === originalLocation) navigate(path) }, event.sessionId)
        return
      }
      void actionsRef.current.activate({ sessionId: event.sessionId }).then((result) => {
        if (request !== epoch) return
        if (result.ok) {
          if (locationKey.current === originalLocation) navigate('/', { state: { hbsSessionId: event.sessionId } })
        } else if (result.error.code !== 'cancelled') useWorkbenchStore.getState().addToast({ type: 'error', message: result.error.message })
      }).catch((failure) => { if (request === epoch) useWorkbenchStore.getState().addToast({ type: 'error', message: failure instanceof Error ? failure.message : uiTextRef.current('无法打开通知对应的会话。') }) })
    })
    return () => { epoch += 1; stopOpen?.() }
  }, [navigate])
  return null
}
