// SPDX-License-Identifier: MPL-2.0
import {
  hasHostMcpProcessTreeContainment,
  requestHostMcpProcessTreeTermination,
  terminateHostMcpProcessTreeAndWait,
  type McpStdioProcess,
} from './mcp-process-containment'

const terminatedMcpProcesses = new WeakSet<object>()

function directMcpProcessKill(proc: McpStdioProcess) {
  try {
    proc.kill()
  } catch {
    // Test-only/uncontained process doubles do not carry Host containment.
  }
}

export function terminateProcess(
  proc: McpStdioProcess,
) {
  if (terminatedMcpProcesses.has(proc)) return
  if (requestHostMcpProcessTreeTermination(proc)) return
  directMcpProcessKill(proc)
  terminatedMcpProcesses.add(proc)
}

export async function terminateMcpProcessAndWait(
  proc: McpStdioProcess,
  timeoutMs = 2_000,
) {
  // MCP stdio shutdown: EOF, a bounded grace period, then the existing process-tree owner.
  // Protocol-limit failures already requested immediate termination and skip grace.
  if (!proc.killed && !terminatedMcpProcesses.has(proc) && proc.exitCode === null && proc.signalCode === null) {
    const exited = waitForExit(proc, timeoutMs)
    try { proc.stdin.end() } catch { terminateProcess(proc) }
    await exited
  }
  if (hasHostMcpProcessTreeContainment(proc)) {
    await terminateHostMcpProcessTreeAndWait(proc, timeoutMs)
    terminatedMcpProcesses.add(proc)
    return
  }
  if (proc.exitCode !== null || proc.signalCode !== null) return
  const closed = waitForExit(proc, timeoutMs)
  terminateProcess(proc)
  if (!await closed && proc.exitCode === null && proc.signalCode === null) {
    throw new Error('mcp_process_tree_termination_unconfirmed')
  }
}

function waitForExit(proc: McpStdioProcess, timeoutMs: number): Promise<boolean> {
  const closed = new Promise<boolean>((resolve) => {
    const finish = (confirmed: boolean) => {
      clearTimeout(timer)
      proc.off('close', onTerminal)
      proc.off('exit', onTerminal)
      resolve(confirmed)
    }
    const onTerminal = () => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    proc.once('close', onTerminal)
    proc.once('exit', onTerminal)
  })
  return closed
}
