// SPDX-License-Identifier: MPL-2.0
import type { AppLocale } from '../core'

/** Loaded with the product-link receiver, outside the startup catalog. */
export const PRODUCT_LINK_MESSAGES: Readonly<Record<AppLocale, string>> = {
  'en-US': 'Open this address on your phone.',
  'zh-CN': '请在手机上打开此地址。',
  'zh-TW': '請在手機上開啟此位址。',
  'ja-JP': 'このアドレスはスマートフォンで開いてください。',
  'ko-KR': '휴대폰에서 이 주소를 열어 주세요.',
  'fr-FR': 'Ouvrez cette adresse sur votre téléphone.',
  'de-DE': 'Öffnen Sie diese Adresse auf Ihrem Smartphone.',
  'es-ES': 'Abre esta dirección en tu teléfono.',
  'ru-RU': 'Откройте этот адрес на телефоне.',
  'pt-BR': 'Abra este endereço no seu telefone.',
  'it-IT': 'Apri questo indirizzo sul telefono.',
}
