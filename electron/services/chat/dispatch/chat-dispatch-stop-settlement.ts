// SPDX-License-Identifier: MPL-2.0
/** Stop-aware settlement boundary for one active Main chat dispatch entry. */

type FailedDispatchResult = {
  ok: false
  errorCode: string
  assistantResponseText: string
}

export type ChatDispatchStopSettlement<T extends { ok: boolean }> =
  | Readonly<{
      kind: 'ordinary'
      result: T
    }>
  | Readonly<{
      kind: 'explicit_stop'
      result: T | FailedDispatchResult
    }>

export async function settleChatDispatchWithStop<T extends { ok: boolean }>(input: Readonly<{
  run: () => Promise<T>
  stopRequested: () => boolean
  dispatchAborted: () => boolean
  commitStoppedTurn: () => void
  createCancelledResult: () => FailedDispatchResult
  markTerminalProjection: <TResult extends object>(result: TResult) => TResult
}>): Promise<ChatDispatchStopSettlement<T>> {
  let result: T
  try {
    result = await input.run()
  } catch (error) {
    if (!input.stopRequested() || !input.dispatchAborted()) throw error
    input.commitStoppedTurn()
    return {
      kind: 'explicit_stop',
      result: input.markTerminalProjection(input.createCancelledResult()),
    }
  }

  if (input.stopRequested() && input.dispatchAborted()) {
    input.commitStoppedTurn()
    return {
      kind: 'explicit_stop',
      result: input.markTerminalProjection(input.createCancelledResult()),
    }
  }
  return { kind: 'ordinary', result }
}
