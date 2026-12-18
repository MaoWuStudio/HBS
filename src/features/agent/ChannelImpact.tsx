// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { auxiliaryTasks, capabilityPlan, modelTiers, resolveAuxiliaryPlan, routedCapabilities, type AuxiliarySnapshot } from '@shared/providers/auxiliaryRouting'
import { useI18n } from '@/i18n/I18nProvider'
import { auxiliaryTaskNames, capabilityNames, useAuxiliaryText } from './auxiliaryRoutingText'

/** Display configured references only. Never select a credential, open a task or test a route here. */
export function ChannelImpact({ provider, personas, fresh }: { provider: string; personas: string[]; fresh: boolean }) {
  const { t } = useI18n()
  const text = useAuxiliaryText()
  const [routes, setRoutes] = useState<AuxiliarySnapshot | null>()
  useEffect(() => {
    setRoutes(undefined)
    if (fresh || !window.workbench?.getAuxiliaryRouting) return
    let active = true
    void window.workbench.getAuxiliaryRouting().then(snapshot => {
      if (active) setRoutes(snapshot)
    }).catch(() => { if (active) setRoutes(null) })
    return () => { active = false }
  }, [provider, fresh])
  const refs = new Set<string>()
  if (routes) {
    const { settings, modalities, original } = routes
    for (const task of ['default', ...auxiliaryTasks] as const) {
      const plan = resolveAuxiliaryPlan(settings, task)
      if (plan?.targets.some(target => target.provider === provider)) refs.add(text(auxiliaryTaskNames[task]))
    }
    for (const tier of modelTiers) {
      if (settings.modelTiers?.[tier]?.provider === provider) refs.add(text('插件模型档位') + ' · ' + text(({ fast: '快速', balanced: '均衡', deep: '深入' })[tier]))
    }
    for (const capability of routedCapabilities) {
      const name = text(capabilityNames[capability])
      const route = modalities?.[capability]
      if (route?.provider === provider) refs.add(name)
      for (const scope of settings.routes ?? []) {
        if (scope.capability !== capability || scope.mode === 'off') continue
        if (!capabilityPlan(settings, scope, original).targets.some(target => target.provider === provider)) continue
        const owner = route?.installations?.find(entry => entry.installationId === scope.installationId && entry.purposeId === scope.purposeId)
        refs.add([name, owner?.label ?? scope.purposeId, scope.taskId].filter(Boolean).join(' · '))
      }
    }
  }
  return <div className="hbs-channel__notice" role="status">
    {t('prototype.directory.impact')}
    {!!personas.length && <div>{t('prototype.directory.roles')} · {personas.join(' / ')}</div>}
    {!!refs.size && <div>{t('prototype.directory.routes')} · {[...refs].join(' / ')}</div>}
    {routes === null && <div>{t('prototype.directory.partial')}</div>}
  </div>
}
