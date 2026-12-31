// SPDX-License-Identifier: MPL-2.0
import { diagnosticKey } from '../../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../../harness/runtime-events/diagnostic-journal'
import type { ProviderResponseRecordingContext } from '../diagnostics/provider-response-recording'
import type { ResolvedGoogleGenerateContentEndpoint } from './endpoint'

export interface VertexRequestContext {
  readonly recording?: ProviderResponseRecordingContext
  readonly wire?: number
  readonly onVertexRequestId?: (id: string) => void
}

// One observer per native HTTP response, including retries and continuation hops.
// https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/api-errors#identify-requests-for-support
export function observeVertexGenerateContent(
  endpoint: ResolvedGoogleGenerateContentEndpoint,
  response: Response,
  streaming: boolean,
  context?: VertexRequestContext,
) {
  if (!endpoint.isVertex) return
  const capture = (vertexSupportId: string, vertexIdSource: 'x-goog-request-id' | 'responseId') => {
    context?.onVertexRequestId?.(vertexSupportId)
    const request = context?.recording
    recordDiagnostic({
      kind: 'vertex_request_id', protocol: 'google-generate-content', transport: 'http',
      vertexIdSource, vertexSupportId, httpStatus: response.status, wire: context?.wire,
      ...(request && {
        session: diagnosticKey(request.sessionId), turn: diagnosticKey(request.sessionId, request.turnId),
        ...(request.requestId && { request: diagnosticKey(request.sessionId, request.requestId) }),
      }),
    })
  }
  if (!streaming || !response.ok) {
    const id = response.headers.get('x-goog-request-id')
    if (id) capture(id, 'x-goog-request-id')
    if (id || !response.ok) return
  }
  // A streaming error may be the next frame. Save the first ID as soon as it arrives.
  let recorded = false
  return (body: unknown) => {
    if (recorded || !body || typeof body !== 'object' || !('responseId' in body)) return
    const id = body.responseId
    if (typeof id === 'string' && id) {
      recorded = true
      capture(id, 'responseId')
    }
  }
}
