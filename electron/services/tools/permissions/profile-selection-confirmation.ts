// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

import type { HbsPermissionApprovalSource } from '@shared/permissions/permissionConfirmation'
import type {
  HbsApprovalReviewer,
  HbsApprovalPolicy,
  HbsPermissionProfileId,
  HbsPermissionProfileKind,
  HbsUserSelectablePermissionProfileId,
} from '@shared/permissions/permissionProfiles'

const profileSelectionIntentBrand = Symbol('HbsProfileSelectionIntent')
const profileSelectionConfirmationBrand = Symbol('HbsProfileSelectionConfirmation')
const issuedIntents = new WeakSet<object>()
const issuedConfirmations = new WeakSet<object>()
const consumedConfirmations = new WeakSet<object>()

export interface HbsProfileSelectionIntent {
  readonly [profileSelectionIntentBrand]: true
  readonly sessionId: string
  readonly sessionInstanceId: string
  readonly currentProfileId: HbsPermissionProfileId
  readonly currentApprovalPolicy: HbsApprovalPolicy
  readonly currentApprovalReviewer: HbsApprovalReviewer
  readonly expectedRevision: number
  readonly expectedSelectionDigest: `sha256:${string}`
  readonly targetProfileId: HbsUserSelectablePermissionProfileId
  readonly targetApprovalPolicy: HbsApprovalPolicy
  readonly targetApprovalReviewer: HbsApprovalReviewer
  readonly targetProfileKind: HbsPermissionProfileKind
  readonly expectedCatalogDigest: `sha256:${string}`
  readonly targetProfileDigest: `sha256:${string}`
  readonly targetCompilerVersion: string
  readonly targetWorkspaceBindingDigest?: `sha256:${string}`
}

export interface HbsProfileSelectionConfirmation {
  readonly [profileSelectionConfirmationBrand]: true
  readonly intent: Readonly<HbsProfileSelectionIntent>
  readonly parentWindow: object
  readonly webContents: object
  readonly mainFrame: object
  readonly confirmationId: string
  readonly confirmedAt: string
  /** 本次批准来自交互确认，还是命中了已保存的免确认授权。两者不互相伪装。 */
  readonly approvalSource: HbsPermissionApprovalSource
}

export function issueHbsProfileSelectionIntent(input: Readonly<{
  sessionId: string
  sessionInstanceId: string
  currentProfileId: HbsPermissionProfileId
  currentApprovalPolicy?: HbsApprovalPolicy
  currentApprovalReviewer?: HbsApprovalReviewer
  expectedRevision: number
  expectedSelectionDigest: `sha256:${string}`
  targetProfileId: HbsUserSelectablePermissionProfileId
  targetApprovalPolicy?: HbsApprovalPolicy
  targetApprovalReviewer?: HbsApprovalReviewer
  targetProfileKind: HbsPermissionProfileKind
  expectedCatalogDigest: `sha256:${string}`
  targetProfileDigest: `sha256:${string}`
  targetCompilerVersion: string
  targetWorkspaceBindingDigest?: `sha256:${string}`
}>): Readonly<HbsProfileSelectionIntent> {
  const intent: HbsProfileSelectionIntent = Object.freeze({
    [profileSelectionIntentBrand]: true as const,
    ...input,
    currentApprovalPolicy: input.currentApprovalPolicy ?? 'on-request',
    currentApprovalReviewer: input.currentApprovalReviewer ?? 'user',
    targetApprovalPolicy: input.targetApprovalPolicy ?? 'on-request',
    targetApprovalReviewer: input.targetApprovalReviewer ?? 'user',
  })
  issuedIntents.add(intent)
  return intent
}

export function isIssuedHbsProfileSelectionIntent(
  value: unknown,
): value is Readonly<HbsProfileSelectionIntent> {
  return Boolean(value && typeof value === 'object' && issuedIntents.has(value as object))
}

export function issueHbsProfileSelectionConfirmation(input: Readonly<{
  intent: unknown
  parentWindow: object
  webContents: object
  mainFrame: object
  confirmedAt?: Date
  confirmationId?: string
  /** 省略按交互确认处理。 */
  approvalSource?: HbsPermissionApprovalSource
}>): Readonly<HbsProfileSelectionConfirmation> | null {
  if (!isIssuedHbsProfileSelectionIntent(input.intent)) return null
  const confirmedAt = (input.confirmedAt ?? new Date()).toISOString()
  const confirmationId = input.confirmationId ?? randomUUID()
  if (!confirmationId || !Number.isFinite(Date.parse(confirmedAt))) return null
  const confirmation: HbsProfileSelectionConfirmation = Object.freeze({
    [profileSelectionConfirmationBrand]: true as const,
    intent: input.intent,
    parentWindow: input.parentWindow,
    webContents: input.webContents,
    mainFrame: input.mainFrame,
    confirmationId,
    confirmedAt,
    approvalSource: input.approvalSource ?? 'interactive',
  })
  issuedConfirmations.add(confirmation)
  return confirmation
}

/**
 * A recognized confirmation is burned before its synchronous database commit.
 * Clone/shape mismatches do not consume the real capability; a failed commit
 * does, so retrying always requires a fresh Main-owned approval.
 */
export function consumeHbsProfileSelectionConfirmation(
  value: unknown,
): Readonly<HbsProfileSelectionConfirmation> | null {
  if (
    !value
    || typeof value !== 'object'
    || !issuedConfirmations.has(value as object)
    || consumedConfirmations.has(value as object)
  ) return null
  consumedConfirmations.add(value as object)
  return value as Readonly<HbsProfileSelectionConfirmation>
}
