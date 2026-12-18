// SPDX-License-Identifier: MPL-2.0
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'

/**
 * §V2 图上的钉评论 = 带坐标的批注：一条 pin 就是一条带 annotation 的引用，
 * host（sourceLabel）= 图片文件名，text = 锚点描述（#1 · 左上 · 23%, 41%），note = 评论正文。
 * 批注 id 按母版 `'ia-' + capId` 的约定带上图片附件 id 与编号，输入器抽屉、编辑器重开、已发附件三处靠它认出彼此。
 * 这里只放输入器 / 已发附件常驻要用的几个判断；坐标 → 文案那几段在 imagePinAnchors.ts，随编辑器懒加载。
 */
export const IMAGE_PIN_ANNOTATION_PREFIX = 'ia-'
const IMAGE_PIN_ANCHOR_PATTERN = /^#\d+ · /u

/** 这条批注钉在哪张图上（输入器里那张图的附件 id）；不是钉评论就是 undefined。 */
export function imagePinOwner(annotationId: string | undefined): string | undefined {
  if (!annotationId?.startsWith(IMAGE_PIN_ANNOTATION_PREFIX)) return undefined
  const separator = annotationId.lastIndexOf(':')
  return separator > IMAGE_PIN_ANNOTATION_PREFIX.length ? annotationId.slice(IMAGE_PIN_ANNOTATION_PREFIX.length, separator) : undefined
}

export function imagePinNumber(annotationId: string | undefined): number | undefined {
  if (!annotationId?.startsWith(IMAGE_PIN_ANNOTATION_PREFIX)) return undefined
  const value = Number(annotationId.slice(annotationId.lastIndexOf(':') + 1))
  return Number.isInteger(value) && value > 0 ? value : undefined
}

/** 已发附件那边没有附件 id，只认 id 前缀 + 锚点写法：图片 host 的钉评论走引文块、不占芯片。 */
export function isImagePinQuote(quote: Pick<ChatUserTurnDraftQuote, 'annotation' | 'source' | 'text'>): boolean {
  return Boolean(quote.annotation?.id?.startsWith(IMAGE_PIN_ANNOTATION_PREFIX) && !quote.source && IMAGE_PIN_ANCHOR_PATTERN.test(quote.text))
}

/** 引文块的行文案：锚点头两段（#1 · 左上）+ 评论——模型收到的也是这一行的意思。 */
export function imagePinRowText(quote: Pick<ChatUserTurnDraftQuote, 'annotation' | 'text'>): string {
  const head = quote.text.split(' · ').slice(0, 2).join(' · ')
  const note = quote.annotation?.note ?? ''
  return head ? `${head} · ${note}` : note
}
