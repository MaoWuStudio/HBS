// SPDX-License-Identifier: MPL-2.0
import net from 'node:net'
import type { Plugin } from 'vite'

function isAccessDenied(host: string, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EACCES') resolve(true)
      else if (error.code === 'EADDRINUSE') resolve(false) // Vite handles occupied ports.
      else reject(error)
    })
    probe.listen(port, host, () => probe.close(() => resolve(false)))
  })
}

/** Windows can exclude an entire port range even when no process is listening. */
export function windowsDevelopmentPort(): Plugin {
  return {
    name: 'hbs-windows-development-port',
    apply: 'serve',
    async config({ server }, { isPreview }) {
      if (isPreview || server?.middlewareMode || server?.host !== '127.0.0.1'
        || server.port !== undefined || server.strictPort) return
      if (!await isAccessDenied(server.host, 5173)) return

      // Preserve a stable origin for localStorage when possible. Port 0 lets Vite pick a free port.
      const port = await isAccessDenied(server.host, 6173) ? 0 : 6173
      console.warn(`[HBS] Windows denied access to port 5173. Using ${port || 'a system-assigned port'} instead.`)
      return { server: { port } }
    },
  }
}
