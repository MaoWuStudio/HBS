// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { useI18n } from '@/i18n/I18nProvider'

export function CredentialStorageNotice({ className }: { className: string }) {
  const [basic, setBasic] = useState(false)
  const { t } = useI18n()
  useEffect(() => {
    if (window.workbench?.platform !== 'linux') return
    let active = true
    void window.workbench.getProductBootstrap().then(state => {
      if (active) setBasic(state.linuxBasicStorage === true)
    }).catch(() => { /* A missing status does not establish a backend. */ })
    return () => { active = false }
  }, [])
  return basic ? <div className={className} role="status">{t('apiConfig.linuxBasicStorage')}</div> : null
}
