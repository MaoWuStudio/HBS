// SPDX-License-Identifier: MPL-2.0
// This gateway wraps each standard chunk or completion, including tool calls, in { packet: ... }.
function unwrap(body) {
  const packet = body?.packet
  if (!packet || !Array.isArray(packet.choices)) throw new Error('Expected a packet containing choices.')
  return packet
}

module.exports = {
  transformSseEvent({ data }) {
    if (data === '[DONE]') return { dataFrames: ['[DONE]'] }
    return { dataFrames: [unwrap(JSON.parse(data))] }
  },
  transformResponse({ json }) {
    return unwrap(json)
  },
}
