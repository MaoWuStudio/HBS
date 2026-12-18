// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState, type ComponentProps } from 'react'
import { WorkbenchBrowserSurface as BrowserSurface } from '../../../../../plugins/browser/src/WorkbenchBrowserSurface'
import { BrowserEnvironmentProvider } from '../../../../../plugins/browser/src/environment'
import { browserClient } from '../../../../../plugins/browser/src/bridge'
import type { HbsBrowserClient, HbsBrowserReferences, HbsBrowserReview } from '@hongbaoshu/frontend-api/plugin'
import { applyBrowserComposerReferences } from '@/features/browser/browserComposerReferences'
import { useNativeSurfaceVisible } from '@/features/workbench/nativeSurfaceVisibility'

// These native-owner fixtures run the current plugin component over the actual
// browserV1 domain. Opaque installed-frame enforcement is tested separately in
// workbench-packages.integration.test.ts, through ExtensionAppFrame.
const host = window.workbench as typeof window.workbench & {
  browserFixtureRequest: HbsBrowserClient['request']
}
browserClient.request = async (method, input) => {
  const value = await host.browserFixtureRequest(method, input)
  if (method === 'mutateAnnotation') {
    const mutation = (input as { mutation: { action: string; annotationId?: string } }).mutation
    const id = mutation.action === 'create' ? (value as HbsBrowserReview).selectedAnnotationId : mutation.annotationId
    if (id && ['create', 'update', 'reply'].includes(mutation.action)) {
      const refs = await host.browserFixtureRequest('resolveReferences', { tabId: (value as HbsBrowserReview).tabId!, annotationIds: [id] })
      applyBrowserComposerReferences(refs, { scope: 'main' }, mutation.action === 'create' ? 'attach' : 'update')
    }
  }
  return value
}
browserClient.subscribe = listener => {
  const state = host.onBrowserWorkbenchStateChanged(value => listener({ type: 'state', value }))
  const review = host.onBrowserWorkbenchReviewChanged(value => listener({ type: 'review', value }))
  const library = host.onBrowserWorkbenchLibraryChanged?.(() => listener({ type: 'library' }))
  return () => { state(); review(); library?.() }
}

export function WorkbenchBrowserSurface(props: ComponentProps<typeof BrowserSurface>) {
  const nativeVisible = useNativeSurfaceVisible()
  const [overlay, setOverlay] = useState(false)
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.source !== window || event.data?.channel !== 'hbs:app') return
      const message = event.data
      if (message.type === 'browser:overlay') { setOverlay(message.active === true); return }
      if (message.type !== 'browser:attach-reference' && message.type !== 'workbench:action') return
      void (async () => {
        try {
          if (message.type === 'browser:attach-reference') {
            const refs: HbsBrowserReferences = await host.browserFixtureRequest('resolveReferences', message.input)
            applyBrowserComposerReferences(refs, { scope: 'main' })
          }
          window.postMessage({ channel: 'hbs:app-result', requestId: message.requestId, result: { ok: true, value: null } }, '*')
        } catch (error) {
          window.postMessage({ channel: 'hbs:app-result', requestId: message.requestId, result: { ok: false, error: { code: 'fixture_request_failed', message: String(error) } } }, '*')
        }
      })()
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [])
  return <BrowserEnvironmentProvider value={{ language: 'zh-CN', sessionId: null, workspaceId: null, workspacePath: null, nativeVisible: nativeVisible && !overlay, fileIconMode: 'color' }}><BrowserSurface {...props} /></BrowserEnvironmentProvider>
}
