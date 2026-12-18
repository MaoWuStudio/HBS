// SPDX-License-Identifier: MPL-2.0
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { Components } from 'react-markdown'
import { MarkdownContent } from '@/components/content/MarkdownContent'
import { PrototypeWebLink } from './PrototypeWebLink'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './PrototypeUserBody.css'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'

/**
 * 母版 `鸿宝书 用户消息`（W16 轮）的真前端实现：气泡里那一块内容 —— 折叠容器在外、富文本在内。
 * 气泡的外形（右对齐 / max-width:76% / padding / 圆角 / 13.5px 1.75 / 底色）留在 UserMessageTemplate，
 * 这里一概不碰；附件胶囊是气泡里的另一个平级槽，也不进折叠（它自己有两行 line-clamp）。
 *
 * 母版那份用手写正则 + dangerouslySetInnerHTML 渲染 markdown，因为 .dc.html 里没有 markdown 组件。
 * 真前端有 react-markdown，所以这里照母版的**视觉契约**实现，不搬那段解析器。
 *
 * 两条已知副作用（这一轮不解决，别当 bug 修）：
 * ① 划词引用抓的是渲染后的文本 —— 选中 `**粗体**` 引出来是「粗体」，星号没了；
 * ② 折叠起来的那一段选不中（overflow:hidden），要引用被折叠的内容得先展开。
 * 导航器的 data-turn-label 读的仍是原始文本，不受影响。
 */

/** 收起时压到几行。绑在气泡自己的行高上（em 而不是 px）：母版有密度开关，写死 280px 在紧凑档下就变成 12 行了。 */
const COLLAPSED_LINES = 10.5
const COLLAPSED_MAX_HEIGHT = `calc(${COLLAPSED_LINES} * 1.75em)`

const WRAP_STYLE: CSSProperties = { display: 'flex', flexDirection: 'column', alignItems: 'stretch', minWidth: 0 }
const TOGGLE_ROW_STYLE: CSSProperties = { display: 'flex', justifyContent: 'flex-start', marginTop: 2 }

export const PrototypeUserBody = memo(function PrototypeUserBody({ text, sessionId }: { text: string; fade?: string; sessionId?: string }) {
  const uiText = usePrototypeText()
  const [open, setOpen] = useMessagePresentationState('user-body', false)
  const revealAnchor = useCallback(() => setOpen(true), [setOpen])
  const [over, setOver] = useState(false)
  const [collapsedHeight, setCollapsedHeight] = useState<number>()
  const inner = useRef<HTMLDivElement | null>(null)

  // 高度是会变的（表格换行、代码块横滚条出现、字体加载完成），所以「是否溢出」持续观测，不是挂载时量一次。
  const sync = useCallback(() => {
    const element = inner.current
    if (!element || !element.isConnected) return
    const styles = window.getComputedStyle(element)
    const lineHeight = parseFloat(styles.lineHeight) || (parseFloat(styles.fontSize) || 13.5) * 1.75
    setCollapsedHeight(lineHeight * COLLAPSED_LINES)
    setOver(element.scrollHeight > lineHeight * COLLAPSED_LINES + 1)
  }, [])
  useEffect(() => {
    sync()
    window.addEventListener('resize', sync)
    void document.fonts?.ready?.then?.(sync)
    const element = inner.current
    const observer = element && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    observer?.observe(element!)
    return () => { window.removeEventListener('resize', sync); observer?.disconnect() }
  }, [sync, text])

  const components = useMemo<Components>(() => {
    // 标题不认：退化成加粗一行，字号不变。右对齐、最宽 76% 的气泡里没有文档结构可供标题去领，
    // 而行首 # 恰恰是用户正常打字最容易误撞的写法（「# 1 这个问题」）。
    const asBold: NonNullable<Components['h1']> = ({ children, node: _node, ...props }) => <p {...props}><strong>{children}</strong></p>
    return {
      h1: asBold, h2: asBold, h3: asBold, h4: asBold, h5: asBold, h6: asBold,
      table: ({ children, node: _node, ...props }) => <div className="prototype-user-body__table"><table {...props}>{children}</table></div>,
      // 用户发图走附件通道，气泡里只显示成链接
      img: ({ src, alt }) => { const url = typeof src === 'string' ? src : ''; return <PrototypeWebLink href={url} sessionId={sessionId} imageFallback>{alt || url}</PrototypeWebLink> },
      // 裸 <a href> 在 Electron 里会把 renderer 导航走，所以一律拦下来交给偏好（内置浏览器面板或系统浏览器）
      a: ({ href = '', children, node: _node, ...props }) => <PrototypeWebLink {...props} href={href} sessionId={sessionId}>{children}</PrototypeWebLink>,
    }
  }, [sessionId])

  return <div style={WRAP_STYLE}>
    <div style={{ position: 'relative', overflow: 'hidden', maxHeight: open ? 'none' : collapsedHeight ?? COLLAPSED_MAX_HEIGHT }}>
      <div ref={inner} className="prototype-user-body" style={over && !open && collapsedHeight !== undefined ? {
        maskImage: `linear-gradient(to bottom, #000 ${Math.max(0, collapsedHeight - 64)}px, transparent ${collapsedHeight}px)`,
        WebkitMaskImage: `linear-gradient(to bottom, #000 ${Math.max(0, collapsedHeight - 64)}px, transparent ${collapsedHeight}px)`,
      } : undefined}>
        <MarkdownContent cacheSyntax text={text} components={components} onRevealAnchor={revealAnchor} />
      </div>
      {/* The mask fades the text itself at the measured viewport edge, independent of bubble color. */}
    </div>
    {over && <div style={TOGGLE_ROW_STYLE}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="prototype-user-body-toggle">{open ? uiText('收起') : uiText('展开全部')}</button>
    </div>}
  </div>
})
