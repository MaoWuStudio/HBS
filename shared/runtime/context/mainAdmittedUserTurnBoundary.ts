// SPDX-License-Identifier: MPL-2.0
declare const mainAdmittedUserTurnBoundaryBrand: unique symbol

/**
 * Opaque proof of the exact user message admitted by Main. Object identity is
 * held in this process-local module; a structurally similar or IPC-cloned value
 * is never accepted.
 */
export interface MainAdmittedUserTurnBoundaryToken {
  readonly [mainAdmittedUserTurnBoundaryBrand]: true
}

export interface MainAdmittedUserTurnBoundaryClaims {
  readonly sessionId: string
  readonly userMessageId: string
  readonly userTimestamp: number
  readonly userContentFingerprint: string
}

const claimsByToken = new WeakMap<object, Readonly<MainAdmittedUserTurnBoundaryClaims>>()

export function issueMainAdmittedUserTurnBoundary(
  claims: Readonly<MainAdmittedUserTurnBoundaryClaims>,
): Readonly<MainAdmittedUserTurnBoundaryToken> | null {
  if (
    !claims.sessionId
    || !claims.userMessageId
    || !Number.isSafeInteger(claims.userTimestamp)
    || claims.userTimestamp < 0
    || !claims.userContentFingerprint
  ) return null
  const frozenClaims = Object.freeze({ ...claims })
  const token = Object.freeze(Object.create(null)) as MainAdmittedUserTurnBoundaryToken
  claimsByToken.set(token, frozenClaims)
  return token
}

export function resolveMainAdmittedUserTurnBoundary(
  value: unknown,
  expected: Readonly<{ sessionId: string }>,
): Readonly<MainAdmittedUserTurnBoundaryClaims> | null {
  if (!value || typeof value !== 'object') return null
  const claims = claimsByToken.get(value)
  return claims?.sessionId === expected.sessionId ? claims : null
}
