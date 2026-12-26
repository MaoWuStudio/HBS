// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState, type RefObject } from 'react'
import { Check, Copy, Image, Maximize2, Minimize2 } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'

async function copyPng(svg: string) {
  const image = new window.Image()
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth * 2
  canvas.height = image.naturalHeight * 2
  const context = canvas.getContext('2d')
  if (!context) throw new Error('PNG')
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(data => data ? resolve(data) : reject(new Error('PNG'))))
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
}

export function FigureActions({ owner, source, format, read }: {
  owner: RefObject<HTMLElement | null>
  source: string
  format: 'SVG' | 'JSON' | 'CSV'
  read: () => string
}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const [wide, setWide] = useState(false)
  const [failed, setFailed] = useState(false)
  const [isImage, setImage] = useState(false)
  const { copy, copied } = useCopyFeedback(source + format)
  useEffect(() => {
    if (!wide) return
    const exit = () => { if (document.fullscreenElement !== owner.current) setWide(false) }
    document.addEventListener('fullscreenchange', exit)
    return () => document.removeEventListener('fullscreenchange', exit)
  }, [wide, owner])
  async function expand() {
    if (wide) { await document.exitFullscreen(); return }
    if (owner.current) { await owner.current.requestFullscreen(); setWide(true) }
  }
  async function write(png: boolean) {
    setFailed(false)
    setImage(png)
    try {
      await copy(() => png ? copyPng(read()) : navigator.clipboard.writeText(read()))
    } catch { setFailed(true) }
  }
  const copyFormatLabel = uiText('复制 {{format}}', { format })
  const copyPngLabel = uiText('复制 {{format}}', { format: 'PNG' })
  const screen = wide ? uiText('退出全屏') : uiText('全屏')
  return <>
    <button type="button" aria-label={copyFormatLabel} data-hbs-tooltip={copyFormatLabel} onClick={() => void write(false)}>
      {copied && !isImage ? <Check size={15} /> : <Copy size={15} />}
    </button>
    {format === 'SVG' && <button type="button" aria-label={copyPngLabel} data-hbs-tooltip={copyPngLabel} onClick={() => void write(true)}>
      {copied && isImage ? <Check size={15} /> : <Image size={15} />}
    </button>}
    {typeof document !== 'undefined' && document.fullscreenEnabled && <button type="button" aria-label={screen} data-hbs-tooltip={screen}
      onClick={() => void expand().catch(() => setWide(false))}>{wide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>}
    {failed && <span role="alert">{t('messageList.action.copyFailed')}</span>}
  </>
}
