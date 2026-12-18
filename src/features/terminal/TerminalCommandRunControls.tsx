// SPDX-License-Identifier: MPL-2.0
import type { CSSProperties } from 'react'
import type { TerminalCommandMode } from '@shared/terminal/terminalWorkbench'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const buttonStyle: CSSProperties = { flex: 'none', width: 'auto', height: 22, padding: '0 8px 0 6px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--text-secondary)', cursor: 'pointer', whiteSpace: 'nowrap' }

/** Shared by the lazy code-block affordance and its mounted command controller. */
export function TerminalCommandRunControls({ disabled, starting, hasExecution, onRun }: {
  disabled: boolean; starting: boolean; hasExecution?: boolean; onRun: (mode?: TerminalCommandMode) => void
}) {
  const text = usePrototypeText()
  return <span className="hbs-command-run-actions" style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flex: 'none' }}>
    <button type="button" className="hbs-command-run" style={buttonStyle} disabled={disabled} data-hbs-tooltip={text('运行')} onClick={() => onRun()}>
      <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15l12-7.5z" /></svg>
      {text(starting ? '正在启动' : hasExecution ? '重新运行' : '运行')}
    </button>
    <button type="button" className="hbs-command-run hbs-command-run--new" style={{ ...buttonStyle, width: 24, padding: 0, justifyContent: 'center' }} disabled={disabled} data-hbs-tooltip={text('在新终端中运行')} aria-label={text('在新终端中运行')} onClick={() => onRun('new')}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5M6 8l4 4-4 4m8 2h8m-4-4v8" /></svg>
    </button>
  </span>
}
