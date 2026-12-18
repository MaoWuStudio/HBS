// SPDX-License-Identifier: MPL-2.0
import type { Confirmation } from '@/components/ui/workbenchUi'
import type { PrototypeText } from '@/i18n/usePrototypeText'

export function removeBillingConfirmation(text: PrototypeText, name: string): Confirmation {
  return {
    title: `${text('移除账务授权')} · ${name}`,
    body: text('移除本机账务授权？聊天密钥会保留，OpenAI 平台上的 Admin API key 不会被撤销。'),
    label: text('移除'), tone: 'danger',
  }
}

export function discardBillingConfirmation(text: PrototypeText, name: string): Confirmation {
  return {
    title: `${text('OpenAI 账务授权')} · ${name}`,
    body: text('放弃未保存的账务设置？'),
    label: text('放弃修改'), tone: 'danger',
  }
}
