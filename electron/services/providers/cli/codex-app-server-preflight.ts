// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'

import type { CliRuntimeHealthProjection } from './cli-runtime-health'
import { classifyCodexStatusFailure } from './cli-runtime-health'
import { createCodexHostManagedCliRuntime } from './host-managed-cli-runtime'
import { resolveCliSpawnCommand, terminateChildProcess } from './process-utils'
import {
  createRuntimeOutputDecoder,
  createRuntimeProcessLocaleGuard,
} from './runtime-locale-guard-port'

const PREFLIGHT_REQUEST_ID = 'hbs-codex-preflight-initialize-1'

function boundedDiagnostic(value: string): string | undefined {
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized ? normalized.slice(0, 500) : undefined
}

export async function probeCodexAppServer(
  timeoutMs = 8_000,
): Promise<CliRuntimeHealthProjection> {
  const runtime = createCodexHostManagedCliRuntime({
    backendType: 'codex',
    providerName: 'codex-cli-preflight',
  })
  const invocation = resolveCliSpawnCommand('codex', ['app-server', ...(runtime.configArgs ?? [])])
  const localeGuard = createRuntimeProcessLocaleGuard({ env: runtime.env })
  const stderrDecoder = createRuntimeOutputDecoder(localeGuard.snapshot)
  let stderr = ''
  let stdoutBuffer = ''

  return await new Promise<CliRuntimeHealthProjection>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const proc = spawn(invocation.command, invocation.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: localeGuard.env,
    })

    const finish = (projection: CliRuntimeHealthProjection) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      terminateChildProcess(proc)
      runtime.cleanup()
      resolve(projection)
    }

    const unavailable = (error: unknown) => finish({
      runtimeHealth: 'runtime_unavailable',
      healthMessage: boundedDiagnostic(error instanceof Error ? error.message : String(error)),
    })
    proc.stdin?.on('error', unavailable)
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += stderrDecoder.decode(chunk)
      if (stderr.length > 4_096) stderr = stderr.slice(-4_096)
    })

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutBuffer += chunk.toString('utf8')
      while (true) {
        const newlineIndex = stdoutBuffer.indexOf('\n')
        if (newlineIndex < 0) break
        const line = stdoutBuffer.slice(0, newlineIndex).trim()
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
        if (!line) continue
        try {
          const message = JSON.parse(line) as {
            id?: unknown
            error?: { message?: unknown }
          }
          if (message.id !== PREFLIGHT_REQUEST_ID) continue
          if (message.error) {
            const diagnostic = typeof message.error.message === 'string'
              ? message.error.message
              : 'Codex app-server rejected the initialize request.'
            finish({
              runtimeHealth: 'protocol_incompatible',
              healthMessage: boundedDiagnostic(diagnostic),
            })
            return
          }
          try {
            proc.stdin?.write(`${JSON.stringify({ method: 'initialized' })}\n`)
          } catch {
            // The initialize response already proved protocol compatibility.
          }
          finish({ runtimeHealth: 'ready' })
          return
        } catch {
          // Ignore non-protocol stdout and wait for the bounded initialize response.
        }
      }
    })

    proc.once('spawn', () => {
      if (settled) return
      try {
        proc.stdin?.write(`${JSON.stringify({
          id: PREFLIGHT_REQUEST_ID,
          method: 'initialize',
          params: {
            clientInfo: { name: 'HongBaoShu', version: '1.0.0' },
            capabilities: null,
          },
        })}\n`)
      } catch (error) { unavailable(error) }
    })
    proc.once('error', unavailable)
    proc.once('close', () => {
      if (settled) return
      const diagnostic = `${stderr}${stderrDecoder.flush()}`
      finish(classifyCodexStatusFailure(diagnostic || 'Codex app-server closed before initialize completed.'))
    })

    timer = setTimeout(() => {
      finish({
        runtimeHealth: 'runtime_unavailable',
        healthMessage: `Codex app-server initialize timed out after ${timeoutMs}ms.`,
      })
    }, timeoutMs)
  })
}
