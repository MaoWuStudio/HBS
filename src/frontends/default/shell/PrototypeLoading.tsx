// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText'

/** Keep the first page paint visible while a deferred surface loads. */
export function PrototypeLoading() {
  const uiText = usePrototypeText()
  return <div role="status" style={{ flex: 1, minWidth: 0, minHeight: 0, height: '100%', display: 'grid', placeContent: 'center', padding: 24, color: 'var(--text-tertiary)', fontSize: 13 }}>{uiText('加载中…')}</div>
}
