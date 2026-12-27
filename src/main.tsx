// SPDX-License-Identifier: MPL-2.0
import { installLiveWatchRtcBridge } from './features/voice/liveWatchRtcBridge'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchErrorBoundary } from './components/common/WorkbenchErrorBoundary'
import { I18nProvider } from './i18n/I18nProvider'
import { installRendererPerformanceProbe } from './shared/rendererPerformance'
import { installRendererFaultHandlers } from './shared/rendererFaults'

const disposeFaultHandlers = installRendererFaultHandlers()
if (import.meta.hot) import.meta.hot.dispose(disposeFaultHandlers)
installRendererPerformanceProbe()

if (location.hash === '#live-screen-reply') {
  void import('./features/voice/LiveScreenReply').then(({ LiveScreenReply }) => {
    createRoot(document.getElementById('root')!).render(<LiveScreenReply />)
  })
} else if (location.hash === '#live-island') {
  void import('./features/voice/liveIslandHost').then(({ mountLiveIslandHost }) => mountLiveIslandHost())
} else {
  if (typeof window.workbench?.onLiveWatchPacket === 'function') {
    const detach = installLiveWatchRtcBridge(window.workbench)
    window.addEventListener('pagehide', detach, { once: true })
    if (import.meta.hot) import.meta.hot.dispose(detach)
  }
  void Promise.all([import('@hbs-selected-frontend'), import('./frontend-runtime/DefaultHbsFrontendRuntime')])
    .then(([{ SelectedFrontend }, { DefaultHbsFrontendRuntime }]) => {
      createRoot(document.getElementById('root')!).render(
        <StrictMode>
          <WorkbenchErrorBoundary boundaryName="root">
            <I18nProvider>
              <DefaultHbsFrontendRuntime>
                <SelectedFrontend />
              </DefaultHbsFrontendRuntime>
            </I18nProvider>
          </WorkbenchErrorBoundary>
        </StrictMode>,
      )
    })
}
