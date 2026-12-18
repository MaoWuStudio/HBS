// SPDX-License-Identifier: MPL-2.0
import { ChevronRight, Check, X, Ban } from 'lucide-react'
import type { AgentHooksSnapshot } from '@shared/agents/agentHooks'
import type { ExtensionHookContribution, InstalledExtension } from '@shared/extensions/extensionContracts'
import { ExtensionHookDetails } from '@/features/extensions/ExtensionHookDetails'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './AgentHookList.css'

type Hook = AgentHooksSnapshot['hooks'][number]

export function AgentHookList({ label, hooks, pluginHooks, configPath, busy, onToggle }: {
  label: string
  hooks: readonly Hook[]
  pluginHooks: readonly { extension: InstalledExtension; hook: ExtensionHookContribution }[]
  configPath: string
  busy: boolean
  onToggle: (hook: Hook) => void
}) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  return <section aria-label={label} className="hbs-agent-hook-group"><header><h2>{label}</h2><span>{hooks.length + pluginHooks.length}</span></header><div className="hbs-agent-hook-list">{hooks.map(hook => {
    const result = hook.lastResult
    const command = hook.resolvedCommand ?? hook.command
    const processStatus = !result ? '' : result.status === 'completed' ? uiText('已执行') : result.status === 'cancelled' ? uiText('已取消') : uiText('失败')
    const status = !result ? '' : result.effect === 'continue' ? uiText('要求继续') : result.effect === 'stop' ? uiText('已停止') : result.blocked ? uiText('已阻断') : result.status === 'completed' ? uiText('已执行') : result.status === 'cancelled' ? uiText('已取消') : uiText('失败')
    const controlResult = !result ? '' : result.effect === 'continue' ? uiText('要求继续') : result.effect === 'stop' ? uiText('已停止') : result.blocked === true ? uiText('已阻断') : result.blocked === false ? uiText('未阻断') : '—'
    const Icon = result?.blocked ? Ban : result?.status === 'completed' ? Check : X
    return <article className="hbs-agent-hook" key={hook.id}>
      <details className="hbs-agent-hook-details">
        <summary>
          <ChevronRight size={14} className="hbs-agent-hook-chevron" aria-hidden="true" />
          <span className="hbs-agent-hook-name">{hook.name}</span>
          {result && <span className="hbs-agent-hook-result" data-error={result.blocked || result.status === 'failed'}><Icon size={13} aria-hidden="true" />{status}</span>}
        </summary>
        <div className="hbs-agent-hook-record">
          <dl>
            <dt>{uiText('来源')}</dt><dd>{configPath}</dd>
            <dt>{uiText(result?.command ? '执行命令' : '命令')}</dt><dd><code>{result?.command ?? command}</code></dd>
            {result?.command && result.command !== command && <><dt>{uiText('配置命令')}</dt><dd><code>{command}</code></dd></>}
            {hook.matcher && <><dt>{uiText('匹配规则')}</dt><dd><code>{hook.matcher}</code></dd></>}
          </dl>
          {result ? <>
            <dl>
              <dt>{uiText('最近执行')}</dt><dd><time dateTime={new Date(result.startedAt).toISOString()}>{new Date(result.startedAt).toLocaleString()}</time></dd>
              <dt>{uiText('结果')}</dt><dd>{processStatus}</dd>
              <dt>{uiText('控制结果')}</dt><dd>{controlResult}</dd>
              {result.reason && <><dt>{uiText('原因')}</dt><dd>{result.reason}</dd></>}
              <dt>{uiText('退出码')}</dt><dd>{result.exitCode ?? '—'}</dd>
              <dt>{uiText('耗时')}</dt><dd>{Math.max(0, result.completedAt - result.startedAt).toLocaleString()} ms</dd>
              {result.cwd && <><dt>{uiText('工作目录')}</dt><dd>{result.cwd}</dd></>}
              {result.sessionId && <><dt>Session</dt><dd>{result.sessionId}</dd></>}
              {result.turnId && <><dt>Turn</dt><dd>{result.turnId}</dd></>}
            </dl>
            {result.error && <pre className="hbs-agent-hook-error">{result.error}</pre>}
            {result.stdout && <section aria-label="stdout"><span>stdout</span><pre tabIndex={0}>{result.stdout}</pre></section>}
            {result.stderr && <section aria-label="stderr"><span>stderr</span><pre tabIndex={0}>{result.stderr}</pre></section>}
          </> : <span>{uiText('暂无执行记录')}</span>}
        </div>
      </details>
      <button type="button" role="switch" aria-checked={hook.enabled} aria-label={hook.name} disabled={busy || !hook.supported} data-hbs-tooltip={hook.supported ? undefined : uiText('当前运行时尚不支持这个钩子时机；配置已保留。')} aria-description={hook.supported ? undefined : uiText('当前运行时尚不支持这个钩子时机；配置已保留。')} onClick={() => onToggle(hook)} className="hbs-agent-hook-switch"><span /></button>
    </article>
  })}{pluginHooks.map(({ extension, hook }) => (
    <article className="hbs-agent-hook" key={JSON.stringify([extension.id, hook.id])}>
      <details className="hbs-agent-hook-details">
        <summary><ChevronRight size={14} className="hbs-agent-hook-chevron" aria-hidden="true" />
          <span className="hbs-agent-hook-name">{hook.name} · {extension.name}</span>
          <span className="hbs-agent-hook-result">{hook.type === 'command'
            ? t(extension.hookTrust?.[hook.id]?.trusted ? 'prototype.extensionHooks.trusted' : 'prototype.extensionHooks.untrusted')
            : t(hook.defaultEnabled === false ? 'prototype.extensionHooks.promptDisabled' : 'prototype.extensionHooks.promptEnabled')}</span>
        </summary>
        <div className="hbs-agent-hook-record"><ExtensionHookDetails hook={hook} /></div>
      </details>
    </article>
  ))}</div></section>
}
