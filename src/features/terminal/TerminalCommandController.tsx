// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef } from 'react'
import { TerminalCommandResult, TerminalRunButton } from './TerminalCommandResult'
import { useTerminalCommand } from './useTerminalCommand'
import type { TerminalCommandControllerProps } from './TerminalCommandBoundary'

export default function TerminalCommandController({ children, commandRoot, runRequested, runMode, ...props }: TerminalCommandControllerProps) {
  const command = useTerminalCommand({ ...props, commandRoot })
  const consumed = useRef(false)
  useEffect(() => {
    if (!runRequested || !command.available || consumed.current) return
    consumed.current = true
    void command.run(runMode)
  }, [command.available, command.run, runMode, runRequested])
  return <>{children({ runButton: <TerminalRunButton command={command} />, runResult: <TerminalCommandResult command={command} /> })}</>
}
