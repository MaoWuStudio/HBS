// SPDX-License-Identifier: MPL-2.0
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { SelectedFrontend } from '@hbs-selected-frontend'
import { WorkbenchErrorBoundary } from './components/common/WorkbenchErrorBoundary'
import { I18nProvider } from './i18n/I18nProvider'
import { DefaultHbsFrontendRuntime } from './frontend-runtime/DefaultHbsFrontendRuntime'
import { installRendererPerformanceProbe } from './shared/rendererPerformance'
import { installRendererFaultHandlers } from './shared/rendererFaults'

const disposeFaultHandlers = installRendererFaultHandlers()
if (import.meta.hot) import.meta.hot.dispose(disposeFaultHandlers)
installRendererPerformanceProbe()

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
