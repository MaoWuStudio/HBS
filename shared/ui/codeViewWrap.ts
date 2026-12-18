// SPDX-License-Identifier: MPL-2.0
/**
 * 五处正文行共用的几何值。开着是原来的折行；关掉时整行按 max-content 撑开走横向滚动，
 * 行号槽 sticky 在左边并补上底色，否则代码会从行号底下穿过去。
 */
export function codeViewWrapValues(on: boolean) {
  return {
    codeWrapOn: on,
    codeWhite: on ? 'pre-wrap' : 'pre',
    codeBreak: on ? 'anywhere' : 'normal',
    codeRowMin: on ? '0' : 'max-content',
    gutterStick: on ? 'static' : 'sticky',
    gutterBg: on ? 'transparent' : 'var(--surface-1)',
  } as const
}
