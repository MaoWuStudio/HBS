// SPDX-License-Identifier: MPL-2.0
/**
 * Renderer-facing truth projection for production capability families.
 *
 * Keep this declarative: it controls presentation only and grants no Host
 * authority. A capability may be enabled either by the Codex tool-permission
 * boundary or by its own Main-owned subsystem boundary.
 */
export const PRODUCTION_CAPABILITY_STATE = Object.freeze({
  browserWorkbench: true,
  cliDetectionAndLogin: true,
  manualRuntimeCapabilityExecution: Object.freeze({
    workspace: true,
    mcp: false,
  }),
  assetManifests: Object.freeze({
    list: true,
    write: true,
    delete: true,
  }),
  workbenchViews: Object.freeze({
    plan: true,
    documents: true,
    diff: true,
    files: true,
  }),
  mcp: Object.freeze({
    surfaceExists: Object.freeze({
      inspect: true,
      start: true,
      stop: true,
      restart: true,
      healthCheck: true,
      readRuntimeState: true,
    }),
    launchAuthority: Object.freeze({
      status: 'available' as const,
    }),
  }),
})

// Product-availability copy only. An unavailable capability belongs to its
// owning subsystem; it is not implicitly part of Codex filesystem permissions.
export const CAPABILITY_UNAVAILABLE_UI_MESSAGE = '此功能当前不可用。'

export type ProductionWorkbenchViewId = keyof typeof PRODUCTION_CAPABILITY_STATE.workbenchViews

export function isProductionWorkbenchViewAvailable(viewId: string): boolean {
  const viewState = PRODUCTION_CAPABILITY_STATE.workbenchViews as Readonly<Record<string, boolean | undefined>>
  return viewState[viewId] !== false
}
