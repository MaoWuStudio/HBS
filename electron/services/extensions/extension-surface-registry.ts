// SPDX-License-Identifier: MPL-2.0
import type { HbsResolvedSurfaceSlotItem } from '@hongbaoshu/frontend-api/plugin'
import type { ExtensionManifestV1 } from '@shared/extensions/extensionContracts'
import { sanitizeExtensionCss } from '@shared/extensions/extensionCustomization'
import { resolveExtensionLocaleBundle } from '@shared/extensions/extensionLocalization'
import { readExtensionText } from './extension-files'
import { inspectExtensionCapabilityResources, isProtectedExtensionResource } from './extension-resource-policy'

type Installation = { id: string; enabled: boolean; installed: boolean; manifest: ExtensionManifestV1 }

export function listSurfaceViews(owners: readonly Installation[], installationId: string,
  filter: { slotId?: unknown; contract?: unknown }, language?: string) {
  if (filter.slotId !== undefined && typeof filter.slotId !== 'string' || filter.contract !== undefined && typeof filter.contract !== 'string') throw new Error('Invalid slot filter.')
  const caller = owners.find(item => item.installed && item.enabled && item.id === installationId)
  if (!caller) throw new Error('Slot owner unavailable.')
  const slots = new Map((caller.manifest.contributes.surfaceSlots ?? []).map(slot => [caller.manifest.id + ':' + slot.id, slot]))
  const views: HbsResolvedSurfaceSlotItem[] = []
  for (const owner of owners) {
    if (!owner.enabled || !owner.installed) continue
    const locale = language && resolveExtensionLocaleBundle(owner.manifest.i18n, language)
    for (const view of owner.manifest.contributes.surfaceViews ?? []) {
      const slot = slots.get(view.targetSlot)
      if (!slot || slot.contract !== view.contract || filter.contract && filter.contract !== slot.contract
        || filter.slotId && filter.slotId !== slot.id && filter.slotId !== view.targetSlot) continue
      const title = locale && locale['surfaceViews.' + view.id + '.title']
      const description = locale && locale['surfaceViews.' + view.id + '.description']
      views.push({ ...view, ...(title ? { title } : {}), ...(description ? { description } : {}), extensionId: owner.id,
        packageId: owner.manifest.id, viewRef: owner.id + ':' + view.id })
    }
  }
  const replacements = new Map<string, string>()
  for (const candidate of views) {
    if (!candidate.replacesViewId) continue
    const target = views.find(view => candidate.targetSlot === view.targetSlot && (
      candidate.replacesViewId === view.packageId + ':' + view.id || candidate.replacesViewId === view.viewRef
      || candidate.replacesViewId === view.id && view.packageId === caller.manifest.id))
    if (!target || replacements.has(target.viewRef)) continue
    let end: string | undefined = candidate.viewRef
    while (end && end !== target.viewRef) end = replacements.get(end)
    if (!end) replacements.set(target.viewRef, candidate.viewRef)
  }
  return views.map(view => ({ ...view, ...(replacements.has(view.viewRef) ? { overriddenByViewRef: replacements.get(view.viewRef) } : {}) }))
}

/** Called inside the manager's installation lock. Only the manager can mint or revoke a document token. */
export async function resolveSurfaceView(owners: readonly Installation[], callerId: string, appId: string, request: Record<string, unknown>,
  capture: boolean, packageRootFor: (id: string) => string, language?: string) {
  const views = listSurfaceViews(owners, callerId, {}, language)
  let view: HbsResolvedSurfaceSlotItem | undefined = views.find(item => item.viewRef === request.viewRef)
  const caller = owners.find(owner => owner.id === callerId && owner.enabled && owner.installed)!
  if (capture && !view && typeof request.viewRef === 'string') {
    const own = caller.manifest.contributes.surfaceViews?.find(item => caller.id + ':' + item.id === request.viewRef)
    if (own) view = { ...own, viewRef: request.viewRef, extensionId: caller.id, packageId: caller.manifest.id }
  }
  if (request.viewRef !== undefined && !view || capture && request.appId !== undefined && view) throw new Error('Unknown or ambiguous surface.')
  if (!view && !capture || capture && view && (view.extensionId !== callerId || view.kind !== 'app-frame')) throw new Error('Invalid viewport target.')
  const owner = view ? owners.find(item => item.id === view.extensionId && item.installed && item.enabled)! : caller
  const app = view ?? caller.manifest.contributes.apps.find(item => item.id === (request.appId ?? appId))
  if (!app || !app.entry) throw new Error('Unknown application.')
  const appWithEntry = { ...app, entry: app.entry }
  const packageRoot = packageRootFor(owner.id)
  const { protectedResources } = await inspectExtensionCapabilityResources(packageRoot, undefined, owner.manifest.contributes.skills?.map(skill => skill.entry))
  if (isProtectedExtensionResource(protectedResources, appWithEntry.entry)) throw new Error('Private package resource.')
  const source = await readExtensionText(packageRoot, appWithEntry.entry)
  return { view, app: appWithEntry, targetId: owner.id, protectedResources, packageRoot,
    ...(view?.kind === 'style-pack' ? { style: { ...view, kind: view.kind, css: sanitizeExtensionCss(source).css } } : {}) }
}
