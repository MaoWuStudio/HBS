// SPDX-License-Identifier: MPL-2.0
export const HBS_DURABLE_SAMPLING_RETRY_POLICY = Object.freeze({
  maxAttempts: 6,
  allowUnclassified: false,
  baseDelayMs: 2_000,
  maxDelayMs: 30_000,
  jitterRatio: 0.15,
  maxUnreachableWindowMs: 300_000,
})
