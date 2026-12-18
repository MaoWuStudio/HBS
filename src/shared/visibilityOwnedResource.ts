// SPDX-License-Identifier: MPL-2.0
export type VisibilityOwnedResourceCleanup = () => void

const NOOP_CLEANUP: VisibilityOwnedResourceCleanup = () => undefined

export function activateVisibilityOwnedResource(
  active: boolean,
  setup: () => void | VisibilityOwnedResourceCleanup,
): VisibilityOwnedResourceCleanup {
  if (!active) {
    return NOOP_CLEANUP
  }

  const cleanup = setup()
  let released = false
  return () => {
    if (released) return
    released = true
    cleanup?.()
  }
}
