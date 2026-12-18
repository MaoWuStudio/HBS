// SPDX-License-Identifier: MPL-2.0
import type { ProviderQuotaChannel } from '@shared/providers/providerQuota'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import { presentProviderQuota } from './providerQuotaPresentation'

type QuotaPresentation = ReturnType<typeof presentProviderQuota>
type PoolPresentation = Omit<QuotaPresentation, 'windows'> & {
  windows: (Omit<QuotaPresentation['windows'][number], 'usedPercent'> & { usedPercent?: number })[]
}
const names: Record<string, string> = { openai: 'OpenAI', 'openai-codex': 'OpenAI Codex', anthropic: 'Anthropic', google: 'Google', deepseek: 'DeepSeek', xai: 'xAI', 'claude-code': 'Claude Code' }

/** Group by configured channel identity, never vendor label. Ranges do not add accounts or units. */
export function presentProviderQuotaPools(channels: ProviderQuotaChannel[], locale: string, text: PrototypeText, labels: Record<string, string> = {}) {
  const groups = new Map<string, ProviderQuotaChannel[]>()
  for (const channel of channels) groups.set(channel.provider, [...(groups.get(channel.provider) ?? []), channel])
  return [...groups].map(([provider, members]) => {
    const name = labels[provider] ?? names[provider] ?? provider
    if (members.length === 1) return { provider, name, members, presentation: presentProviderQuota(members[0], locale, text) as PoolPresentation }
    const identities = (member: ProviderQuotaChannel) => member.credentialIds ?? [member.id]
    const identityCount = new Set(members.flatMap(identities)).size
    const measuredIdentities = new Set(members.filter(member => member.reading).flatMap(identities))
    const spendLimitedIdentities = new Set(members.filter(member => member.reading?.spendControlReached).flatMap(identities))
    const spendLimited = spendLimitedIdentities.size
    const allSpendLimited = spendLimited > 0 && spendLimited === identityCount
    const isSpendLimitedMember = (member: ProviderQuotaChannel) => {
      if (member.reading?.spendControlReached) return true
      const memberIdentities = identities(member)
      return memberIdentities.length > 0 && memberIdentities.every(id => spendLimitedIdentities.has(id))
    }
    const windows = new Map<string, { name: string; remaining: number[]; notes: Set<string> }>()
    const balances = new Map<string, { name: string; values: { amount: string; label: string }[] }>()
    const costs = new Map<string, QuotaPresentation['costs'][number]>()
    for (const member of members) {
      const view = presentProviderQuota(member, locale, text)
      // Account/project scopes can overlap; never add these charges across keys.
      for (const cost of view.costs) costs.set(JSON.stringify([cost.name, cost.value, cost.note]), cost)
      if (isSpendLimitedMember(member)) continue
      member.reading?.windows.forEach((window, index) => {
        const key = JSON.stringify([window.id, window.durationSeconds, window.label])
        const group = windows.get(key) ?? { name: view.windows[index].name, remaining: [], notes: new Set<string>() }
        if (view.windows[index].note) group.notes.add(view.windows[index].note)
        group.remaining.push(Math.max(0, 100 - window.usedPercent)); windows.set(key, group)
      })
      member.reading?.balances.forEach((balance, index) => {
        const unit = balance.unit ?? balance.currency
        // An amount without a reported unit cannot be compared across identities.
        const key = JSON.stringify([balance.id, unit ?? member.id])
        const group = balances.get(key) ?? { name: [view.balances[index].name, unit].filter(Boolean).join(' · '), values: [] }
        group.values.push({ amount: balance.amount, label: view.balances[index].value }); balances.set(key, group)
      })
    }
    const windowRows = [...windows.values()].map(group => {
      const low = Math.min(...group.remaining), high = Math.max(...group.remaining)
      const format = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 1 })
      const value = text('剩余 {{percent}}%', { percent: low === high ? format(low) : `${format(low)}–${format(high)}` })
      return { name: group.name, value, usedLabel: value, note: [...group.notes].join(' / ') || undefined }
    })
    const balanceRows = [...balances.values()].map(group => {
      const ordered = [...group.values].sort((left, right) => Number(left.amount) - Number(right.amount))
      const low = ordered[0], high = ordered[ordered.length - 1]
      return { name: group.name, value: low.label === high.label ? low.label : `${low.label}–${high.label}`, parts: [] }
    })
    const pending = new Set(members.filter(member => !member.reading).flatMap(identities).filter(id => !measuredIdentities.has(id))).size
    const stale = new Set(members.filter(member => member.reading && member.status !== 'ready').flatMap(identities)).size
    const notices = [...new Set(members.filter(member => member.status !== 'ready').map(member => presentProviderQuota(member, locale, text).notice).filter(Boolean))]
    const notice = [
      pending ? text('{{count}} 个身份额度未知', { count: pending }) : '',
      stale ? text('{{count}} 个身份未更新', { count: stale }) : '',
      spendLimited && !allSpendLimited ? text('{{count}} 个身份已达支出上限', { count: spendLimited }) : '',
      ...notices,
    ].filter(Boolean).join(' · ')
    const times = members.flatMap(member => member.observedAt === undefined ? [] : [member.observedAt])
    const updated = times.length ? text('上次更新 {{time}}', { time: new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(Math.min(...times)) }) : ''
    const costRows = [...costs.values()]
    const spendControlRows = spendLimited
      ? [{ name: text('支出控制'), value: allSpendLimited ? text('已达上限') : text('{{count}} 个身份已达上限', { count: spendLimited }) }]
      : []
    const details = (allSpendLimited
      ? [...spendControlRows, ...windowRows, ...balanceRows, ...costRows]
      : [...windowRows, ...balanceRows, ...costRows, ...spendControlRows]
    ).map(row => ({ name: row.name, value: row.value }))
    const summary = allSpendLimited
      ? text('已达支出上限')
      : details.map(row => `${row.name} · ${row.value}`).join(' · ') || text('额度未知')
    const presentation: PoolPresentation = { summary, subtitle: [text('{{count}} 个身份', { count: identityCount }), notice, updated].filter(Boolean).join(' · '), details, windows: windowRows, balances: balanceRows, costs: costRows, notice, updated }
    return { provider, name, members, presentation }
  })
}
