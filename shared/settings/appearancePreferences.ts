// SPDX-License-Identifier: MPL-2.0
/** First-paint preference values; the full setting metadata uses these same definitions. */
export const DEFAULT_FILE_ICON_MODE = 'color' as const
export const READING_WIDTH_PREFERENCE = { default: 760, min: 760, max: 900, step: 10 } as const
export const DEFAULT_CHAT_NAVIGATION = { show: 'auto', side: 'left', style: 'capsules' } as const
export const DEFAULT_MODEL_SELECTOR = { channelLayout: 'row', channelBarSide: 'top' } as const
