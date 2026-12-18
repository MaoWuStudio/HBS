// SPDX-License-Identifier: MPL-2.0
import type { ReferenceIconAsset } from '@/features/content/referenceIconAssets'

const fillRule = (value?: string) => value === 'evenodd' || value === 'nonzero' ? value : undefined

export function AssetGlyph({ asset, size, className, label }: { asset: ReferenceIconAsset; size: number; className?: string; label?: string }) {
  return <svg width={size} height={size} viewBox={asset.vb} fill="none" fillRule={fillRule(asset.fr)} stroke={asset.stroke ? 'currentColor' : 'none'} strokeWidth={asset.stroke ? 1.6 : 0} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden={label ? undefined : true} aria-label={label} role={label ? 'img' : undefined} focusable="false" style={{ display: 'block', flexShrink: 0 }}>
    {asset.p.map((path, index) => <path key={index} d={path.d} fill={path.f} opacity={path.o} fillRule={fillRule(path.r)} />)}
  </svg>
}
