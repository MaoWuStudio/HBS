// SPDX-License-Identifier: MPL-2.0
import type { ProviderActivity } from '@shared/providers/providerActivity'
import { useI18n } from '@/i18n/I18nProvider'
import { describeProviderActivity, providerActivityHasError } from '@/features/chat/activity/providerActivityPresentation'
import { readProviderActivitySources } from '@/features/chat/attachments/webSourcesProjection'
import { ChatSourceRows } from './ChatSources'
import './ProviderActivity.css'

export function ProviderActivityDetails({ activity }: { activity: ProviderActivity }) {
  const { t, locale } = useI18n()
  const sources = readProviderActivitySources(activity).sources
  const errorCode = activity.details?.errorCode
  const statusEvidence = activity.details?.statusEvidence
  const requestUsage = activity.requestUsage
  const cost = requestUsage?.cost
  const usd = cost?.usdPerUnit === undefined ? undefined : cost.value * cost.usdPerUnit
  const requestCost = cost ? usd !== undefined && Number.isFinite(usd)
    ? `USD ${new Intl.NumberFormat(locale, { maximumFractionDigits: 10 }).format(usd)}`
    : `${cost.value} ${cost.unit}` : undefined
  return <div className="provider-activity-details" data-provider-activity-id={activity.id}>
    <p>{t(activity.declared ? 'prototype.chat.providerActivityDelegated' : 'prototype.chat.providerActivityUnexpected')}</p>
    {activity.query && <div><span className="provider-activity-details__label">{t('prototype.chat.providerActivityQuery')}</span><p className="provider-activity-details__query">{activity.query}</p></div>}
    {typeof errorCode === 'string' && <p>{t('prototype.chat.providerActivityError', { reason: errorCode })}</p>}
    {statusEvidence && new Set(Object.values(statusEvidence)).size > 1 && <p>{t('prototype.chat.providerActivityStatusEvidence', { evidence: Object.entries(statusEvidence).map(([source, status]) => `${source}: ${status}`).join(' · ') })}</p>}
    {sources.length > 0 && <div><span className="provider-activity-details__label">{t('prototype.chat.providerActivityVisitedSources')}</span><ChatSourceRows sources={sources} /></div>}
    {requestCost && <p>{t('prototype.chat.providerReportedRequestCost', { cost: requestCost })}</p>}
    {requestUsage?.toolUnits && Object.entries(requestUsage.toolUnits).filter(([, value]) => value !== 0).map(([unit, value]) => <p key={unit}>{t('prototype.chat.providerReportedToolUnits', { unit, value })}</p>)}
    <p className="provider-activity-details__muted">{t('prototype.chat.providerActivityUsageUnknown')}</p>
  </div>
}

/** Legacy timeline uses the same observation and source components as the active frontend. */
export function ProviderActivityRow({ activity }: { activity: ProviderActivity }) {
  const { t } = useI18n()
  return <details className={`provider-activity-row${providerActivityHasError(activity) ? ' provider-activity-row--error' : ''}`}>
    <summary>{describeProviderActivity(activity, t)}</summary>
    <ProviderActivityDetails activity={activity} />
  </details>
}
