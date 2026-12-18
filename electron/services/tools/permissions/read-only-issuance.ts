// SPDX-License-Identifier: MPL-2.0
/** Each owner keeps its own issuer in module scope. A copied record or another issuer's lease cannot pass. */
export function readOnlyIssuer() {
  const issued = new WeakSet<object>()
  return {
    issue(resource: object) { issued.add(resource) },
    current(resource: object, signal?: AbortSignal, valid?: () => boolean) {
      return issued.has(resource) && !signal?.aborted && (!valid || valid())
    },
    revoke(resource: object) { issued.delete(resource) },
  }
}
