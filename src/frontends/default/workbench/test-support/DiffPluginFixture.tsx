// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext, useMemo, type PropsWithChildren } from 'react'
import type { HbsGitReviewClient } from '@hongbaoshu/frontend-api/plugin'
import { useWorkbenchStore } from '@/store'
import { useI18n } from '@/i18n/I18nProvider'
import { setCodeViewWrap } from '@/features/workbench/codeViewWrap'
import { DiffEnvironmentProvider, type DiffEnvironment } from '../../../../../plugins/diff/src/environment'
import { useWorkbenchDiffModel as usePackageModel } from '../../../../../plugins/diff/src/useWorkbenchDiffModel'
import { useWorkbenchGitModel } from '../useWorkbenchGitModel'

const Host = createContext<ReturnType<typeof useWorkbenchGitModel> | null>(null)
/** Test-only public port adapter: the shipped package has no Host Store/IPC imports. */
export function DiffPluginFixture({ visible, summaryVisible = visible, children }: PropsWithChildren<{ visible: boolean; summaryVisible?: boolean }>) {
  const host = useWorkbenchGitModel({ visible, summaryVisible })
  const { locale } = useI18n()
  const client = useMemo<HbsGitReviewClient>(() => ({ request: async (method, input) => {
    const api = window.workbench
    const payload = { folderPath: host.workspacePath, context: host.context, ...input }
    if (method === 'read') return api.getWorkspaceGitReview(payload)
    if (method === 'summary') return api.getWorkspaceGitSummary(payload)
    if (method === 'mutate') return api.mutateWorkspaceGitReview(payload as Parameters<typeof api.mutateWorkspaceGitReview>[0])
    if (method === 'commit') return api.commitWorkspaceGitReview(payload as Parameters<typeof api.commitWorkspaceGitReview>[0])
    if (method === 'push') return api.pushWorkspaceGitReview(payload as Parameters<typeof api.pushWorkspaceGitReview>[0])
    if (method === 'readTextWindow') { const value = input as { path: string; startLine?: number; maxLines?: number }; return api.readWorkspaceTextWindow(host.workspacePath, value.path, { startLine: value.startLine, maxLines: value.maxLines }, host.context) }
    throw new Error(`Unexpected fixture request ${method}`)
  } } as HbsGitReviewClient), [host.workspacePath, host.context])
  const action = useMemo<DiffEnvironment['action']>(() => async input => {
    if (input.type === 'open-git') return host.openGitPopover(input.anchor ? { getBoundingClientRect: () => DOMRect.fromRect(input.anchor), contains: () => false } : undefined)
    if (input.type === 'set-code-wrap') return setCodeViewWrap(input.value)
    if (input.type === 'focus-file') return useWorkbenchStore.getState().setSessionFocus({ path: input.path, source: 'diff' })
    if (input.type === 'open-file') return useWorkbenchStore.getState().openWorkbenchSurface('files', { path: input.path, workspacePath: host.workspacePath })
    if (input.type === 'notify') return useWorkbenchStore.getState().addToast({ message: input.message, type: input.level === 'success' ? 'info' : input.level })
  }, [host.openGitPopover, host.workspacePath])
  return <Host.Provider value={host}><DiffEnvironmentProvider value={{ client, action, language: locale, theme: 'light', fileIconMode: 'color', context: { ...host.appContext, sessionId: host.appContext.sessionId ?? undefined } }}>{children}</DiffEnvironmentProvider></Host.Provider>
}
export function useWorkbenchDiffModel(input: { visible: boolean; summaryVisible?: boolean }) {
  const host = useContext(Host)!
  const plugin = usePackageModel(input)
  return { ...plugin, ...host, review: input.visible ? plugin.review : host.review }
}
