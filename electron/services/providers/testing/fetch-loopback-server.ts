// SPDX-License-Identifier: MPL-2.0
import { once } from 'node:events'
import type { AddressInfo, Server } from 'node:net'

// https://fetch.spec.whatwg.org/#port-blocking
// A customized OS dynamic range can assign these ports to listen(0). Keep
// this fixture rule out of production endpoint and Provider admission policy.
const fetchBlockedPorts = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
])

/** Returns the bound address while retaining the actual listener's reservation. */
export async function listenOnFetchLoopback(server: Server, host: '127.0.0.1' | '127.0.0.2' = '127.0.0.1'): Promise<AddressInfo> {
  while (true) {
    server.listen(0, host)
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing HTTP fixture address')
    if (!fetchBlockedPorts.has(address.port)) return address
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}
