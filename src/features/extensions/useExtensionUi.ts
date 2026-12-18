// SPDX-License-Identifier: MPL-2.0
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import type { CommandDialogState } from './ExtensionCommandDialog'
import type { ModelDialogResult, ModelDialogState } from './ExtensionModelDialog'
import type { ModelPickerMenu } from '@shared/extensions/modelPicker'
import type { ExtensionAppDocument, ExtensionResult } from '@shared/extensions/extensionContracts'
import type { HbsPluginUi } from '@hongbaoshu/frontend-api/plugin'
import { WorkbenchUiContext } from '@/components/ui/workbenchUi'

const unavailable = { ok: false, error: { code: 'unavailable', message: 'Host UI is unavailable.' } } as const
const invalid = { ok: false, error: { code: 'invalid_app_state', message: 'Invalid UI request.' } } as const

/** UI requests make no grants. A plugin can ask a question, never accept a Host approval. */
export function useExtensionUi(document: ExtensionAppDocument, enabled: boolean) {
  const ui = useContext(WorkbenchUiContext)
  const pending = useRef<AbortController | null>(null)
  const [dialog, setDialog] = useState<ModelDialogState>()
  const [commandDialog, setCommandDialog] = useState<CommandDialogState>()
  const commandPicker = enabled && !!document.capabilities?.commandPickerV1
  const picker = enabled && !!document.capabilities?.modelPickerV1
  const interactive = enabled && document.capabilities?.uiInteractionsV1 === 'request' && !!ui
  const modules = document.capabilities?.uiEnvironmentV1 ? (document.uiModules ?? []) : []
  const descriptor: HbsPluginUi | undefined =
    modules.length || interactive || picker || commandPicker
      ? {
          version: 1,
          modules,
          services: [
            ...(commandPicker ? (['command-picker'] as const) : []),
            ...(interactive ? (['confirm', 'notify'] as const) : []),
            ...(picker ? (['model-picker'] as const) : []),
          ],
        }
      : undefined
  const cancel = () => {
    pending.current?.abort()
    pending.current = null
  }
  useLayoutEffect(() => cancel, [document.url, interactive, picker, commandPicker])

  async function requestCommand(input: Record<string, unknown>, current: () => boolean) {
    if (!commandPicker || !current()) return unavailable
    const invoke = (request: unknown) =>
      window.workbench.extensionsAdvancedRequest({
        extensionId: document.extensionId,
        appId: document.appId,
        documentUrl: document.url,
        request,
      })
    if (input.type === 'command-picker:invalidate') {
      if (commandDialog) cancel()
      return invoke({ type: input.type })
    }
    if (pending.current) return unavailable
    if (input.type === 'command-picker:list') {
      const result = await invoke({ type: input.type, target: input.target })
      return current() ? result : unavailable
    }
    if (input.type !== 'command-picker:open' || (navigator.userActivation && !navigator.userActivation.isActive))
      return unavailable
    const controller = (pending.current = new AbortController())
    try {
      const result = await invoke({ type: 'host-command:open', target: input.target, candidate: input.candidate })
      if (!result.ok) return result
      if (controller.signal.aborted || !current()) return unavailable
      const menu = result.value as CommandDialogState['menu']
      const choice = await new Promise<Parameters<CommandDialogState['finish']>[0]>((finish) => {
        controller.signal.addEventListener('abort', () => finish(undefined), { once: true })
        setCommandDialog({
          menu,
          layout: input.layout === true,
          source: document.packageId ?? document.extensionId,
          args: typeof input.args === 'string' ? input.args : '',
          finish,
        })
      })
      if (controller.signal.aborted || !current()) return unavailable
      const response = await invoke(
        choice
          ? { type: 'host-command:commit', target: input.target, token: menu.token, ...choice }
          : { type: 'host-command:cancel', token: menu.token },
      )
      return current() && !controller.signal.aborted ? response : unavailable
    } finally {
      if (pending.current === controller || !pending.current) setCommandDialog(undefined)
      if (pending.current === controller) pending.current = null
    }
  }
  async function requestModel(input: Record<string, unknown>, current: () => boolean) {
    if (!picker || !current()) return unavailable
    const invoke = (request: unknown) =>
      window.workbench.extensionsAdvancedRequest({
        extensionId: document.extensionId,
        appId: document.appId,
        documentUrl: document.url,
        request,
      })
    if (input.type === 'model-picker:invalidate') {
      cancel()
      return invoke(input)
    }
    if (input.type === 'model-picker:list' || input.type === 'model-picker:read') {
      const result = await invoke(input)
      return current() ? result : unavailable
    }
    // Only the trusted renderer can prepare or commit a menu. Never relay these calls from the frame.
    if (
      input.type !== 'model-picker:open' ||
      pending.current ||
      (navigator.userActivation && !navigator.userActivation.isActive)
    )
      return unavailable
    const controller = (pending.current = new AbortController())
    try {
      const prepared = await invoke({
        type: 'host-model:open',
        query: input.query,
        persist: input.persist,
        candidate: input.candidate,
        selected: input.selected,
      })
      if (!prepared.ok) return prepared
      const menu = prepared.value as ModelPickerMenu
      if (controller.signal.aborted || !current()) return unavailable
      const result = await new Promise<ModelDialogResult | undefined>((finish) => {
        controller.signal.addEventListener('abort', () => finish(undefined), { once: true })
        setDialog({ menu, source: document.packageId ?? document.extensionId, finish })
      })
      if (!current() || controller.signal.aborted) return unavailable
      const response = await invoke(
        result
          ? { type: 'host-model:commit', token: menu.token, ...result }
          : { type: 'host-model:cancel', token: menu.token },
      )
      return current() && !controller.signal.aborted ? response : unavailable
    } finally {
      if (pending.current === controller || !pending.current) setDialog(undefined)
      if (pending.current === controller) pending.current = null
    }
  }
  async function request(
    input: Record<string, unknown>,
    admit: () => Promise<ExtensionResult<unknown>>,
    current: () => boolean,
  ) {
    if (!interactive || !ui) return unavailable
    const isConfirm = input.type === 'ui:confirm'
    if (isConfirm && pending.current) return { ok: true, value: false }
    const controller = new AbortController()
    if (isConfirm) pending.current = controller
    try {
      const admitted = await admit()
      if (!admitted.ok) return admitted
      if (!current() || controller.signal.aborted) return unavailable
      const source = document.packageId ?? document.extensionId
      const { title, body, label, message, tone } = input
      if (input.type === 'ui:notify') {
        if (
          typeof message !== 'string' ||
          !message.trim() ||
          (tone !== undefined && tone !== 'success' && tone !== 'info' && tone !== 'error' && tone !== 'warning')
        )
          return invalid
        ui.notify(source + ' · ' + message, tone)
        return { ok: true, value: null }
      }
      if (
        !isConfirm ||
        typeof title !== 'string' ||
        !title.trim() ||
        typeof body !== 'string' ||
        (label !== undefined && (typeof label !== 'string' || !label.trim())) ||
        (tone !== undefined && tone !== 'primary' && tone !== 'danger')
      )
        return invalid
      const accepted = await ui.confirm({ title, body, label, tone, pluginSource: source, signal: controller.signal })
      if (!accepted || controller.signal.aborted || !current()) return { ok: true, value: false }
      const stillAllowed = await admit()
      return { ok: true, value: stillAllowed.ok && current() && !controller.signal.aborted }
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }
  return { descriptor, request, requestModel, requestCommand, commandDialog, dialog, cancel }
}
