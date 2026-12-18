// SPDX-License-Identifier: MPL-2.0
import type { PromptSegmentCategory as WireCategory } from './runtimeContextLedgerContract'

export * from './runtimeContextLedgerContract'
/** Label dictionaries may supply a fallback for plugin categories introduced by newer hosts. */
export type PromptSegmentCategory = Exclude<WireCategory, `plugin-${string}`> | `plugin-${string}`
export * from './runtimeContextLedgerCodec'
