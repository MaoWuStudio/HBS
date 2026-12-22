// SPDX-License-Identifier: MPL-2.0
import type { ProviderQuotaBalance, ProviderQuotaChannel, ProviderQuotaWindow } from '@shared/providers/providerQuota'
import type { PrototypeText } from '@/i18n/usePrototypeText'

/** One presentation for account observations wherever the product shows them. */
export function presentProviderQuota(channel: ProviderQuotaChannel, locale: string, text: PrototypeText) {
  const time = (value: number) => new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value)
  const windowName = (window: ProviderQuotaWindow) => {
    if (window.id === 'codex:spend_control') return text('支出限额')
    if (window.id.startsWith('code_review')) return text('代码审查额度')
    if (window.label === 'monthly') return text('每月额度')
    if (window.label) return window.label
    const label = window.durationSeconds === 604800 ? text('每周额度') : window.durationSeconds === 18000 ? text('5 小时额度') : text('周期额度')
    return /opus|sonnet|cowork|routines/u.test(window.id) ? `${label} · ${window.id.replace('seven_day_', '')}` : label
  }
  const remaining = (window: ProviderQuotaWindow) => text('剩余 {{percent}}%', { percent: Math.max(0, 100 - window.usedPercent).toLocaleString(locale, { maximumFractionDigits: 1 }) })
  const money = (amount: string, currency?: string) => `${currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : currency ? `${currency} ` : ''}${amount}`
  const balance = (item: ProviderQuotaBalance) => item.unit === 'credits' ? text('{{amount}} 点数', { amount: item.amount }) : money(item.amount, item.currency)
  const reason = () => {
    switch (channel.reason) {
      case 'openai_balance_paused': return text('余额读取已断开，显示上次数据。')
      case 'openai_balance_organization_changed': return text('网页组织与已关联组织不一致，上次余额已保留。请切回对应组织。')
      case 'openai_balance_sign_in_required': return text('请在账单窗口完成 OpenAI 登录。')
      case 'openai_balance_unavailable': return text('网页余额暂时无法读取，上次数据已保留。请检查账单窗口。')
      case 'openai_billing_not_connected': return text('设置 Admin API key 后可查询累计消费。')
      case 'openai_billing_authorization': return text('账务密钥无效或没有费用查询权限，请检查 Admin API key。')
      case 'openai_billing_binding_changed': return text('聊天密钥已更换，请确认账务范围并重新保存授权。')
      case 'credential_store_unavailable': return text('本机凭据暂时无法读取，原有数据已保留。')
      case 'google_billing_authorization': return text('Gemini 余额自动读取尚未接入；此处仅支持打开官网账单，不提供授权流程。')
      case 'google_billing_not_connected': return text('请在模型与渠道中连接 Gemini 账单，并关联对应密钥。')
      case 'google_billing_sign_in_required': return text('请打开账单窗口完成 Google 网页登录。')
      case 'google_billing_reconnect_required': return text('旧账务连接需要在 HBS 中重新登录，上次余额与密钥关联已保留。')
      case 'google_billing_paused': return text('已断开账务读取，上次余额与密钥关联已保留；重新连接后可刷新。')
      case 'google_billing_unavailable': return channel.reading ? text('网页余额暂时无法刷新，显示上次读取结果。请检查账务连接。') : text('网页余额暂时无法读取。请检查账务连接。')
      case 'credentials_expired': return channel.status === 'refresh_required' ? text('CLI 查询凭据需要刷新，账号不一定需要重新登录。') : text('请在 Claude Code CLI 中运行 claude auth login，再刷新额度。')
      case 'cli_refresh_unavailable': return text('未能启动 Claude Code CLI。可在终端运行 claude /usage 后重试。')
      case 'cli_refresh_failed': return text('CLI 未能刷新查询凭据。请在终端运行 claude /usage 检查，按 CLI 提示完成登录。')
      case 'credentials_changed': return text('凭据已更新，等待额度查询。')
      case 'credentials_invalid': case 'sign_in_required': return channel.provider === 'claude-code' ? text('请在 Claude Code CLI 中运行 claude auth login，再刷新额度。') : channel.id.includes(':key:') ? text('密钥认证失败，请替换密钥后重试。') : text('请登录此通道后刷新额度。')
      case 'forbidden': return text('当前身份没有额度查询权限。')
      case 'rate_limited': return channel.nextRefreshAt ? text(channel.reading ? '服务商限流，暂用上次数据；{{time}} 后可重试。' : '服务商限流，{{time}} 后可重试。', { time: time(channel.nextRefreshAt) }) : text('额度查询暂时限流，将按服务端要求重试。')
      case 'unsupported_endpoint': return text('当前服务地址尚未接入额度查询。')
      case 'not_integrated': return text('此通道的额度查询尚未接入。')
      case 'not_reported': return text('本次响应未提供额度数据。')
      case 'invalid_response': return text('额度接口返回了无法识别的数据。')
      default: return text('额度暂时刷新失败。')
    }
  }
  const reading = channel.reading, primary = reading?.windows[0], balanceSummary = reading?.balances.map(balance).join(' · ')
  const bill = reading?.costs
  const listPrices = bill?.amounts.flatMap(item => item.listAmount === undefined ? [] : [money(item.listAmount, item.currency)])
  const costs = bill ? [{
    name: text('{{month}} 累计消费 · {{scope}}', { month: new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', timeZone: 'UTC' }).format(bill.startTime), scope: text(bill.scope === 'api_key' ? '指定 API key' : bill.scope === 'project' ? '指定项目' : '整个组织') }),
    value: bill.amounts.map(item => money(item.amount, item.currency)).join(' · ') || text('暂无费用记录'),
    note: [listPrices?.length ? text('折扣前 {{price}}', { price: listPrices.join(' · ') }) : undefined, bill.projectId, bill.apiKeyId, text('截至 {{time}}（UTC）', { time: new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }).format(bill.endTime) })].filter(Boolean).join(' · '),
  }] : []
  const summary = reading?.spendControlReached ? text('已达支出上限') : primary ? `${windowName(primary)} · ${remaining(primary)}` : balanceSummary ? balanceSummary : costs.length ? `${costs[0].name} · ${costs[0].value}` : reading?.unlimitedCredits ? text('额外用量不限额') : channel.status === 'loading' ? text('正在读取额度…') : channel.reason === 'credentials_changed' ? text('待查询') : channel.status === 'refresh_required' ? text('需刷新凭据') : channel.status === 'connection_required' ? text('待连接账单') : channel.status === 'sign_in_required' ? text(channel.id.includes(':key:') ? '密钥认证失败' : '需要登录') : channel.status === 'authorization_required' ? text('需要额外授权') : channel.status === 'not_integrated' ? text('尚未接入') : text('暂不可用')
  const windows = (reading?.windows ?? []).map(window => ({ name: windowName(window), value: remaining(window), usedPercent: window.usedPercent,
    usedLabel: text('已用 {{percent}}%', { percent: window.usedPercent.toLocaleString(locale, { maximumFractionDigits: 1 }) }),
    ...(window.resetsAt ? { note: text('{{time}} 重置', { time: time(window.resetsAt) }) } : {}),
  }))
  const balances = (reading?.balances ?? []).map(item => ({ name: item.id === 'openai_credit' ? text('API 信用余额') : item.id === 'extra_credits' ? text('额外点数') : item.id === 'purchased_credits' ? text('购买余额') : text('账户余额'), value: balance(item),
    parts: [
      ...(item.granted === undefined ? [] : [{ name: text('赠送余额'), value: money(item.granted, item.currency) }]),
      ...(item.paid === undefined ? [] : [{ name: text('充值余额'), value: money(item.paid, item.currency) }]),
    ],
  }))
  const details: Array<{ name: string; value: string; note?: string }> = [
    ...(reading?.spendControlReached ? [{ name: text('支出控制'), value: text('已达上限') }] : []),
    ...windows,
    ...balances.flatMap(item => [{ name: item.name, value: item.value }, ...item.parts]),
    ...costs,
  ]
  const notice = channel.status === 'ready' || channel.status === 'loading' ? '' : reason()
  const updated = channel.observedAt === undefined ? '' : [reading?.sourceLabel, text('上次更新 {{time}}', { time: time(channel.observedAt) })].filter(Boolean).join(' · ')
  const reset = primary?.resetsAt ? text('{{time}} 重置', { time: time(primary.resetsAt) }) : ''
  return { summary, details, windows, balances, costs, notice, updated, subtitle: [notice, updated, reset].filter(Boolean).join(' · ') }
}
