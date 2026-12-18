// SPDX-License-Identifier: MPL-2.0
import WebSocket from 'ws'
import type { ConnectResponsesSocket } from '../responses-websocket'

/** Loopback fixtures run with Electron in Node mode, without Chromium networking. */
export const connectLoopbackResponsesSocket: ConnectResponsesSocket = (url, headers, observer) => {
  const socket = new WebSocket(url, { headers })
  let upgradeHeaders: unknown
  socket.once('upgrade', response => { upgradeHeaders = response.headers })
  socket.once('open', () => observer.opened(upgradeHeaders))
  socket.on('message', data => observer.message(data.toString()))
  socket.on('error', error => observer.failed(Object.assign(error, { name: 'APIConnectionError' })))
  socket.once('close', code => observer.failed(Object.assign(new Error('Responses WebSocket disconnected.'), { name: 'APIConnectionError' }), code))
  socket.once('unexpected-response', (_request, response) => {
    observer.failed(Object.assign(new Error(`Responses WebSocket handshake failed (${response.statusCode}).`), {
      status: response.statusCode,
      headers: response.headers,
    }))
    response.resume()
    socket.terminate()
  })
  return socket
}
