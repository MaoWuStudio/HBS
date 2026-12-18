// SPDX-License-Identifier: MPL-2.0
import { useI18n } from '@/i18n/I18nProvider'

export function OfficePreviewWarnings({ warnings }: { warnings: readonly string[] }) {
  const { t } = useI18n()
  if (!warnings.length) return null
  return <details className="office-document__warnings"><summary>{t('officePreview.warnings', { count: warnings.length })}</summary>{warnings.map((warning, index) => {
    const style = /^Unrecognised (paragraph|run) style: '(.+)' \(Style ID: .+\)$/u.exec(warning)
    const image = /^Embedded image type (.+) cannot be displayed inline\.$/u.exec(warning)
    const message = style ? t('officePreview.unmappedStyle', { style: style[2] })
      : image ? t('officePreview.unsupportedImage', { type: image[1] }) : t('officePreview.conversionNote')
    return <div key={index}><p>{message}</p><details><summary>{t('officePreview.technicalDetails')}</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{warning}</pre></details></div>
  })}</details>
}
