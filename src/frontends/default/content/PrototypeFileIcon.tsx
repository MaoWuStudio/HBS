// SPDX-License-Identifier: MPL-2.0
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { ProviderIcon } from '@/components/brand/ProviderIcon'

/** The imported template's asset boundary; the icon files themselves remain shared. */
export function PrototypeFileIcon(props: { kind?: unknown; path?: unknown; size?: unknown; mode?: unknown; pid?: unknown; provider?: unknown; model?: unknown; name?: unknown; color?: unknown }) {
  const size = typeof props.size === 'number' ? props.size : typeof props.size === 'string' && Number.isFinite(Number(props.size)) ? Number(props.size) : 16
  const path = typeof props.path === 'string' ? props.path : ''
  const mode = props.mode === 'mono' ? 'mono' : props.mode === 'color' ? 'color' : undefined
  if (props.kind === 'provider' || props.kind === 'model') return <ProviderIcon provider={typeof props.pid === 'string' ? props.pid : typeof props.provider === 'string' ? props.provider : typeof props.name === 'string' ? props.name : path} model={typeof props.model === 'string' ? props.model : path} size={size} />
  return <FileTypeIcon path={path} size={size} mode={mode} />
}
