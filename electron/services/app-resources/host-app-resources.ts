// SPDX-License-Identifier: MPL-2.0
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { parseHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'
import { getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import { AppResourceService, currentAppResourceService, installAppResourceService } from './app-resource-service'
import { ManualService } from './manual-service'
import { createSessionResourceSource } from './session-resource-source'

export interface ResolveHostManualDirectoryOptions {
  readonly isPackaged?: boolean
  readonly resourcesPath?: string
  readonly appPath?: string
  readonly execPath?: string
}

export interface InstallHostAppResourceServiceOptions extends ResolveHostManualDirectoryOptions {
  readonly manualDirectory?: string
  readonly verifyManualGuides?: boolean
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

export function resolveHostManualDirectory(options: ResolveHostManualDirectoryOptions = {}): string {
  const isPackaged = options.isPackaged ?? app?.isPackaged ?? false
  if (isPackaged) {
    return path.join(options.resourcesPath ?? process.resourcesPath, 'manual')
  }

  const appPath = options.appPath ?? app?.getAppPath?.() ?? process.cwd()
  const primaryCandidate = path.join(appPath, 'docs/manual')
  const candidates = [primaryCandidate]

  try {
    const realExecDir = path.dirname(fs.realpathSync(options.execPath ?? process.execPath))
    candidates.push(path.resolve(realExecDir, '../../../docs/manual'))
  } catch {
    // Ignore realpath failure and continue with packaged headless fallback.
  }
  candidates.push('/opt/hbs/app/docs/manual')

  for (const candidate of candidates) {
    if (isExistingDirectory(candidate)) {
      return candidate
    }
  }
  return primaryCandidate
}

function collectRequiredManualGuidePaths(): readonly string[] {
  const paths = new Set<string>(['zh-CN/index.md'])
  for (const wireName of ['exec_command', 'read', 'web_fetch'] as const) {
    const entry = getCanonicalToolRegistryEntryByWireName(wireName)
    const matches = entry?.description?.match(/hongbaoshu:\/\/help\/tool-guides\/[a-z0-9_-]+\.md\b/giu) ?? []
    for (const rawAddress of matches) {
      const parsed = parseHongbaoshuAddress(rawAddress)
      if (parsed?.kind === 'help' && parsed.path) {
        paths.add(parsed.path)
      }
    }
  }
  return [...paths]
}

function verifyHostManualGuides(manual: ManualService): void {
  const required = collectRequiredManualGuidePaths()
  if (required.length < 4) {
    throw new Error('headless_manual_guide_inventory_incomplete')
  }
  for (const guidePath of required) {
    const document = manual.read(guidePath)
    if (!document.content.trim()) {
      throw new Error(`headless_manual_guide_empty:${guidePath}`)
    }
  }
}

/** Shared Main/Headless host composition step for `hongbaoshu://help` and `hongbaoshu://session` resources. */
export function installHostAppResourceService(options: InstallHostAppResourceServiceOptions = {}) {
  const manualDirectory = options.manualDirectory ?? resolveHostManualDirectory(options)
  const manual = new ManualService(manualDirectory)
  const service = new AppResourceService(manual, createSessionResourceSource())
  const release = installAppResourceService(service)
  try {
    if (currentAppResourceService() !== service) {
      throw new Error('headless_app_resources_install_failed')
    }
    if (options.verifyManualGuides) {
      verifyHostManualGuides(manual)
    }
  } catch (error) {
    release()
    throw error
  }
  return { manual, service, manualDirectory, release }
}
