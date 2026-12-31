// SPDX-License-Identifier: MPL-2.0

export const SNAPSHOT_ID_PATTERN = /^snap_[0-9a-f]+$/u
export const SNAPSHOT_ELEMENT_REF_NO_AT_PATTERN = /^snap_[0-9a-f]+:\d+$/u

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
