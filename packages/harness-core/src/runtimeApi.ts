// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessCoreConfig,
  HarnessCoreConfigOverrides,
} from './defaultConfig.js'
import type {
  HarnessCompactor,
  HarnessContextCheckpoint,
  HarnessEvent,
  HarnessInputTokenEstimator,
  HarnessModel,
  HarnessRuntimeServices,
  HarnessSessionCompactionInput,
  HarnessSessionCompactionResult,
  HarnessSessionImportInput,
  HarnessSessionSnapshot,
  HarnessStorage,
  HarnessTool,
  HarnessTurnInput,
} from './types.js'

export interface HarnessToolResolverContext {
  readonly sessionId: string
  readonly turnId: string
  readonly session: HarnessSessionSnapshot
  readonly signal: AbortSignal
}

export type HarnessToolResolver = (
  context: Readonly<HarnessToolResolverContext>,
) => readonly HarnessTool[] | Promise<readonly HarnessTool[]>

export interface CreateHarnessCoreOptions {
  readonly model: HarnessModel
  readonly storage?: HarnessStorage
  readonly tools?: readonly HarnessTool[]
  readonly resolveTools?: HarnessToolResolver
  /** Undefined uses the provider-neutral model compactor; null disables compaction. */
  readonly compactor?: HarnessCompactor | null
  /**
   * Conservative synchronous estimator used to fit compaction requests. The
   * UTF-8-byte upper-bound policy is used by default.
   */
  readonly inputTokenEstimator?: HarnessInputTokenEstimator
  /**
   * Best-effort token estimate used for automatic compaction, recent-history
   * retention, and progress measurement. It is never final admission evidence.
   * Undefined reuses `inputTokenEstimator` for backwards compatibility.
   */
  readonly planningInputTokenEstimator?: HarnessInputTokenEstimator
  readonly config?: HarnessCoreConfigOverrides
  readonly runtimeServices?: Partial<HarnessRuntimeServices>
  /** Must be unique among Core instances sharing a storage implementation. */
  readonly runtimeId?: string
}

export interface HarnessCore {
  readonly runtimeId: string
  readonly config: Readonly<HarnessCoreConfig>
  readonly inputTokenEstimator: Readonly<HarnessInputTokenEstimator>
  readonly planningInputTokenEstimator: Readonly<HarnessInputTokenEstimator>
  readonly storage: HarnessStorage
  runTurn(input: Readonly<HarnessTurnInput>): AsyncIterable<HarnessEvent>
  compactSession(
    input: Readonly<HarnessSessionCompactionInput>,
    /** Called once after all batches, under this runtime's session admission.
     * Return 'retain' to keep the transcript and existing checkpoints unchanged.
     * Exceptions and cancellation abort the commit. Do not reenter the runtime.
     */
    beforeCommit?: (
      checkpoint: HarnessContextCheckpoint,
      source: HarnessSessionSnapshot,
    ) => 'commit' | 'retain' | Promise<'commit' | 'retain'>,
  ): Promise<HarnessSessionCompactionResult>
  importSession(
    input: Readonly<HarnessSessionImportInput>,
  ): Promise<HarnessSessionSnapshot>
  getSession(sessionId: string): Promise<HarnessSessionSnapshot | null>
  listSessions(): Promise<readonly HarnessSessionSnapshot[]>
  deleteSession(sessionId: string): Promise<void>
  /** Explicitly repairs turns whose previous runtime owner is known to be gone. */
  recoverSession(sessionId: string): Promise<HarnessSessionSnapshot | null>
  cancelTurn(sessionId: string): boolean
}
