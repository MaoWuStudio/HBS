// SPDX-License-Identifier: MPL-2.0
import type { ImgHTMLAttributes } from 'react'
import productMarkUrl from '@/assets/brand/hongbaoshu-mark.png'
import productMarkInverseUrl from '@/assets/brand/hongbaoshu-mark-inverse.png'

type ProductLogoProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'width' | 'height' | 'alt'> & {
  alt?: string
  decorative?: boolean
  size?: number
  variant?: 'mark' | 'inverse' | 'app-icon'
}

export function ProductLogo({
  alt = '鸿宝书',
  decorative = false,
  size = 32,
  variant = 'mark',
  ...imageProps
}: ProductLogoProps) {
  const source = variant === 'app-icon'
    ? '/brand/hongbaoshu-app-icon.png'
    : variant === 'inverse'
      ? productMarkInverseUrl
      : productMarkUrl

  return (
    <img
      {...imageProps}
      src={source}
      width={size}
      height={size}
      alt={decorative ? '' : alt}
      aria-hidden={decorative || undefined}
      draggable={false}
    />
  )
}
