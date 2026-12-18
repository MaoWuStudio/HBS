// SPDX-License-Identifier: MPL-2.0
import {
  parseRuntimeContextLedgerResponse,
  type RendererRuntimeContextLedgerReadRequest,
  type RuntimeContextLedger,
  type RuntimeContextLedgerDetailLevel,
} from '@shared/runtime/runtimeContextLedger'

export type RuntimeContextLedgerReader = (
  request: RendererRuntimeContextLedgerReadRequest,
) => Promise<unknown>

export async function readSessionContextDrawerRuntimeLedger(input: {
  sessionId: string
  detailLevel: RuntimeContextLedgerDetailLevel
  readLedger: RuntimeContextLedgerReader
}): Promise<RuntimeContextLedger> {
  const request = {
    sessionId: input.sessionId,
    detailLevel: input.detailLevel,
  } as const
  const payload = await input.readLedger(request)
  const ledger = parseRuntimeContextLedgerResponse(payload, request)
  if (!ledger) throw new Error('Main returned an invalid runtime context ledger.')
  return ledger
}
