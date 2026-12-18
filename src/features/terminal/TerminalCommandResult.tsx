// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { ChevronDown, Terminal } from 'lucide-react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { useTerminalCommand } from './useTerminalCommand'
import { TerminalCommandRunControls } from './TerminalCommandRunControls'
import './terminalCommand.css'

type Command = ReturnType<typeof useTerminalCommand>
export function TerminalRunButton({ command }: { command: Command }) {
  if (!command.available || command.running) return null
  return <TerminalCommandRunControls disabled={command.starting || !command.enabled} starting={command.starting} hasExecution={Boolean(command.execution)} onRun={mode => void command.run(mode)} />
}

/** r55 command result layout. Input is explicit; quiet PTY output is not a waiting signal. */
export function TerminalCommandResult({ command }: { command: Command }) {
  const uiText = usePrototypeText()
  const [expanded, setExpanded] = useState(false)
  const [value, setValue] = useState('')
  const { session, execution, status, canInput, running, preview } = command
  if (!session && !command.error) return null
  const exitCode = execution?.exitCode ?? (execution?.status === undefined && session?.execution?.id === execution?.id ? session?.exitCode : null)
  const label = status === 'starting' ? '正在启动' : status === 'closing' ? '正在关闭' : status === 'running' ? '运行中' : status === 'interrupted' ? '已中断' : status === 'error' || status === 'unknown' ? '状态未确认' : status === 'shell_exited' ? '终端已退出' : '已结束'
  const send = () => { const sent = value; void command.input(`${sent}\r`).then(ok => { if (ok) setValue(current => current === sent ? '' : current) }) }
  return <div className="hbs-command-result" role="region" aria-label={uiText('运行结果')} data-execution-id={execution?.id}>
    {command.error && <div role="alert" className="hbs-command-error">{command.error}</div>}
    {session && <>
      <div className="hbs-command-result__bar">
        <span aria-hidden="true" className="hbs-command-result__dot" data-running={running} />
        <span role="status">{uiText(label)}{!running && exitCode !== null && exitCode !== undefined ? ` · ${uiText('退出码 {{code}}', { code: exitCode })}` : ''}</span>
        <span className="hbs-command-result__meta">{session.title}</span>
        <span className="hbs-command-result__last">{expanded ? '' : preview.text.trimEnd().split('\n').at(-1)}</span>
        {canInput && <button type="button" disabled={!command.enabled} aria-label={uiText('中断（Ctrl+C）')} onClick={() => void command.input('\x03')}>{uiText('中断')}</button>}
        <button type="button" aria-label={uiText('在终端中打开')} onClick={() => void command.open()}><Terminal size={13} /></button>
        <button type="button" aria-label={uiText(expanded ? '收起输出' : '展开输出')} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><ChevronDown size={12} style={{ transform: expanded ? 'rotate(180deg)' : undefined }} /></button>
      </div>
      {expanded && <div className="hbs-command-result__body">
        {preview.earlier && <button type="button" className="hbs-command-result__more" onClick={() => void command.open()}>{uiText('显示末尾输出 · 在终端查看或导出完整输出')}</button>}
        <pre>{preview.text}</pre>
        {canInput && <div className="hbs-command-result__input"><span aria-hidden="true">›</span><input aria-label={uiText('继续输入')} placeholder={uiText('继续输入，回车发送')} value={value} disabled={!command.enabled} autoComplete="off" onChange={event => setValue(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); send() } }} /><button type="button" disabled={!command.enabled} onClick={send}>{uiText('发送')}</button></div>}
        <div className="hbs-command-result__actions"><button type="button" onClick={() => void command.quote(false)}>{uiText('引用到会话')}</button><button type="button" onClick={() => void command.quote(true)}>{uiText('交给 AI')}</button></div>
        {session.error && <div role="alert" className="hbs-command-error">{session.error}</div>}
      </div>}
    </>}
  </div>
}
