// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MarketplaceRepairRequest, MarketplaceRepairResult } from '@shared/extensions/marketplaceRepairs'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { useDiscoveryText } from './PluginScopeSelect'

export function CapabilityRepairs({ onChange }: { onChange: () => void }) {
  const ui = useWorkbenchUi()
  const t = useDiscoveryText()
  const [result, setResult] = useState<MarketplaceRepairResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [skip, setSkip] = useState<string[]>([])
  const refresh = useRef(onChange)
  useEffect(() => { refresh.current = onChange }, [onChange])
  const generation = useRef(0)
  const run = useCallback(async (request: MarketplaceRepairRequest) => {
    const sequence = ++generation.current
    setBusy(true)
    setError(false)
    try {
      const response = await window.workbench.extensionsMarketplaceRepair?.(request)
      if (sequence !== generation.current || !response) return
      if (!response.ok) { setError(true); return }
      setResult(response.value)
      if (response.value.receipts.some(receipt => receipt.state === 'installed')) refresh.current()
    } catch { if (sequence === generation.current) setError(true) }
    finally { if (sequence === generation.current) setBusy(false) }
  }, [])
  useEffect(() => {
    void run({ action: 'review' })
    return () => { generation.current++ }
  }, [run])
  if (!result?.plans.length && !result?.receipts.length && !error) return null
  const selected = result?.plans.filter(plan => !plan.blocked && !skip.includes(plan.revision)) ?? []
  const install = async () => {
    const revision = generation.current
    const approved = await ui.confirm({
      title: t('安装所选依赖？', 'Install selected dependencies?'),
      body: selected.map(plan => plan.packageId + ' · ' + plan.source).join('\n') + '\n\n'
        + t('只安装这些插件。挂载、账号授权和提供方选择保持不变。', 'Install these packages only. Mounts, account permissions and provider choices stay unchanged.'),
      label: t('安装', 'Install'), tone: 'primary',
    })
    if (revision === generation.current && approved) await run({ action: 'install', revisions: selected.map(item => item.revision) })
  }
  const reasons = { missing: t('本地目录缺少该包', 'Missing from the local catalog'), ambiguous: t('有多个来源，请核对', 'Multiple sources, review required'),
    incompatible: t('无法作为独立插件安装', 'Cannot install as a separate plugin') }
  const outcomes = { installed: t('已安装，待检查绑定', 'Installed, verify the binding'), changed: t('目标已变更', 'Target changed'),
    failed: t('安装失败，请核对来源', 'Install failed. Check the source.'), uncertain: t('提交状态不明，请核对已安装列表', 'Commit status unknown. Check installed plugins.') }
  return <section style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
    <div className="cap-line">
      <strong>{t('依赖修复', 'Dependency repairs')}</strong>
      <button type="button" disabled={busy} className="hbs-plugin-btn" onClick={() => void run({ action: 'review' })}>{t('重新检查', 'Check again')}</button>
      {selected.length > 0 && <button type="button" disabled={busy || error} className="hbs-plugin-btn hbs-plugin-btn-primary"
        onClick={() => void install()}>{t('安装所选依赖', 'Install selected dependencies')}</button>}
    </div>
    {result?.plans.map(plan => <div key={plan.revision} className="cap-item cap-line">
      <div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" disabled={busy || Boolean(plan.blocked)} checked={!plan.blocked && !skip.includes(plan.revision)}
        onChange={e => setSkip(e.target.checked ? skip.filter(id => id !== plan.revision) : [...skip, plan.revision])} /> {plan.packageId}</label>
        <small>{plan.consumers.join(' · ')}</small>
        <div><small>{plan.blocked ? reasons[plan.blocked] : plan.source}</small></div>
      </div>
      {plan.canAutomate && <button type="button" className="hbs-plugin-btn" disabled={busy}
        onClick={() => void run({ action: plan.automatic ? 'revoke' : 'allow', revision: plan.revision })}>
        {plan.automatic ? t('取消自动安装', 'Cancel automatic installation') : t('下次检查自动安装此声明一次', 'Auto-install this declaration once on next check')}
      </button>}
    </div>)}
    {result?.receipts.map(receipt => <div role="status" key={receipt.packageId}>{receipt.packageId} · {outcomes[receipt.state]}</div>)}
    {error && <p role="alert">{t('修复方案不可用或已变化，请重新检查。', 'The plan changed or is unavailable. Check again.')}</p>}
  </section>
}
