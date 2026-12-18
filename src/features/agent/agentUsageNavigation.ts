// SPDX-License-Identifier: MPL-2.0
// A click can arrive before React mounts the overview. Keep only its opaque id.
let pending: string | undefined
let receive: ((id: string) => void) | undefined

export function openUsageNotice(id: string) {
  if (receive) receive(id)
  else pending = id
}

export function handleUsageNotice(show: (id: string) => void) {
  receive = show
  if (pending) queueMicrotask(() => {
    if (!receive || !pending) return
    const id = pending
    pending = undefined
    receive(id)
  })
  return () => { if (receive === show) receive = undefined }
}
