// SPDX-License-Identifier: MPL-2.0
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import type { ComputerUseToolName } from '@shared/computer-use/computerUseTools'
import type { ProviderImageSidecar } from '../providers/assets/provider-image-sidecar'
import type { startWindowListTiming } from './window-list-timing'

export class ComputerUseServiceError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
    readonly retryable = false,
    readonly targetStarted?: boolean,
  ) {
    super(message)
    this.name = 'ComputerUseServiceError'
  }
}

export interface ExecuteComputerUseToolInput {
  readonly listTiming?: ReturnType<typeof startWindowListTiming>
  readonly goalSignal?: AbortSignal
  readonly assertCurrent?: () => void
  readonly assertObservation?: () => void
  readonly approvedHostWindowId?: string
  readonly allowLiveFeedback?: boolean
  readonly approvedFrameKey?: string
  readonly pointFrameKey?: string
  readonly useTransientElevation?: boolean
  readonly toolName: ComputerUseToolName
  readonly args: Readonly<Record<string, unknown>>
  readonly identity: DesktopControllerIdentity
  readonly apiProvider?: string
  readonly model?: string
  readonly signal?: AbortSignal
  readonly waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
}

export interface ExecuteComputerUseToolOutput {
  readonly ok: boolean
  readonly data: Record<string, unknown>
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly imageSidecar?: ProviderImageSidecar
}
