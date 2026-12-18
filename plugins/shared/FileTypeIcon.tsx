// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext } from 'react'
import { fileReferenceIcon } from '../../shared/ui/referenceIconAssets'
import { AssetGlyph } from './AssetGlyph'
import './FileTypeIcon.css'

export type FileIconMode = 'color' | 'mono'
const FileIconModeContext = createContext<FileIconMode>('color')
export const PluginFileIconModeProvider = FileIconModeContext.Provider
export function usePluginFileIconMode() { return useContext(FileIconModeContext) }

export function FileTypeIcon({ path, size = 16, mode, className }: { path: string; size?: number; mode?: FileIconMode; className?: string }) {
  const currentMode = usePluginFileIconMode()
  const resolvedMode = mode ?? currentMode
  const { asset, key, extension } = fileReferenceIcon(path, resolvedMode)
  return <span className={`file-type-icon${className ? ` ${className}` : ''}`} style={{ width: size, height: size }} data-hbs-file-icon={key} data-hbs-icon-mode={resolvedMode} aria-hidden="true">
    <AssetGlyph asset={asset} size={size} />
    {extension ? <span className="file-type-icon__extension" style={{ fontSize: Math.round(size * 0.36) }}>{extension}</span> : null}
  </span>
}
