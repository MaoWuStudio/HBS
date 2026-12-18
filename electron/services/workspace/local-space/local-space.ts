// SPDX-License-Identifier: MPL-2.0
import { app } from 'electron'
import { existsSync, mkdirSync } from 'fs'
import os from 'os'
import path from 'path'
import {
  DEFAULT_LOCAL_WORKSPACE_DIRECTORY_NAME,
  DEFAULT_LOCAL_WORKSPACE_ID,
  DEFAULT_LOCAL_WORKSPACE_NAME,
} from '@shared/workspace/workspaceConstants'
import type { LocalSpaceConfig, LocalSpaceRef } from '@shared/workspace/workContext'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'

export interface DefaultLocalWorkspaceEntry {
  id: string
  name: string
  path: string
  branch: string
}

export interface ResolvedLocalSpacePaths {
  rootPath: string
  workspacesPath: string
  libraryPath: string
  exportsPath: string
  bootstrapPath: string
  defaultWorkspacePath: string
}

export interface EnsuredDefaultLocalSpace {
  localSpace: LocalSpaceRef
  workspace: DefaultLocalWorkspaceEntry
  paths: ResolvedLocalSpacePaths
}

export interface LocalSpacePathPolicy {
  vendorDir: string
  productDir: string
  recommendedRootPath: string
  legacyRootPath: string
  source: 'environment' | 'config' | 'legacy-existing' | 'default'
}

export interface DefaultLocalSpaceInfo extends EnsuredDefaultLocalSpace {
  pathPolicy: LocalSpacePathPolicy
}

const LOCAL_SPACE_ID = 'local-default'
const LOCAL_SPACE_NAME = 'HongBaoShu Local Space'
const LOCAL_SPACE_VENDOR_DIR = 'Maowu Studio'
const LOCAL_SPACE_PRODUCT_DIR = 'HongBaoShu'

function normalizePath(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed ? path.resolve(trimmed) : null
}

function getDocumentsPath(): string {
  try {
    const documentsPath = app.getPath('documents')
    if (documentsPath) {
      return documentsPath
    }
  } catch {
    // Fall back below when Electron paths are not ready in tests.
  }

  return path.join(os.homedir() || process.cwd(), 'Documents')
}

function resolveRootPath(input?: {
  config?: LocalSpaceConfig | null
  documentsPath?: string
}): {
  rootPath: string
  pathPolicy: LocalSpacePathPolicy
} {
  const documentsPath = input?.documentsPath ?? getDocumentsPath()
  const recommendedRootPath = path.join(documentsPath, LOCAL_SPACE_VENDOR_DIR, LOCAL_SPACE_PRODUCT_DIR)
  const legacyRootPath = path.join(documentsPath, LOCAL_SPACE_PRODUCT_DIR)
  const envRootPath = normalizePath(process.env.HBS_LOCAL_SPACE_ROOT)
  if (envRootPath) {
    return {
      rootPath: envRootPath,
      pathPolicy: {
        vendorDir: LOCAL_SPACE_VENDOR_DIR,
        productDir: LOCAL_SPACE_PRODUCT_DIR,
        recommendedRootPath,
        legacyRootPath,
        source: 'environment',
      },
    }
  }

  const configuredRootPath = normalizePath(input?.config?.rootPath)
  if (configuredRootPath) {
    return {
      rootPath: configuredRootPath,
      pathPolicy: {
        vendorDir: LOCAL_SPACE_VENDOR_DIR,
        productDir: LOCAL_SPACE_PRODUCT_DIR,
        recommendedRootPath,
        legacyRootPath,
        source: 'config',
      },
    }
  }

  if (existsSync(legacyRootPath)) {
    return {
      rootPath: legacyRootPath,
      pathPolicy: {
        vendorDir: LOCAL_SPACE_VENDOR_DIR,
        productDir: LOCAL_SPACE_PRODUCT_DIR,
        recommendedRootPath,
        legacyRootPath,
        source: 'legacy-existing',
      },
    }
  }

  return {
    rootPath: recommendedRootPath,
    pathPolicy: {
      vendorDir: LOCAL_SPACE_VENDOR_DIR,
      productDir: LOCAL_SPACE_PRODUCT_DIR,
      recommendedRootPath,
      legacyRootPath,
      source: 'default',
    },
  }
}

function buildDefaultLocalSpaceInfo(input?: {
  config?: LocalSpaceConfig | null
  documentsPath?: string
}): DefaultLocalSpaceInfo {
  const config = input?.config ?? null
  const rootResolution = resolveRootPath(input)
  const rootPath = rootResolution.rootPath
  const workspacesPath = path.join(rootPath, 'Workspaces')
  const defaultWorkspacePath = normalizePath(process.env.HBS_DEFAULT_WORKSPACE_PATH)
    ?? normalizePath(config?.defaultWorkspacePath)
    ?? path.join(workspacesPath, DEFAULT_LOCAL_WORKSPACE_DIRECTORY_NAME)
  const paths: ResolvedLocalSpacePaths = {
    rootPath,
    workspacesPath,
    libraryPath: path.join(rootPath, 'Library'),
    exportsPath: path.join(rootPath, 'Exports'),
    bootstrapPath: normalizePath(process.env.HBS_BOOTSTRAP_ROOT)
      ?? normalizePath(config?.bootstrapRootPath)
      ?? path.join(rootPath, 'Bootstrap'),
    defaultWorkspacePath,
  }

  return {
    localSpace: {
      id: LOCAL_SPACE_ID,
      kind: 'default-local-space',
      name: LOCAL_SPACE_NAME,
      rootPath: paths.rootPath,
    },
    workspace: {
      id: DEFAULT_LOCAL_WORKSPACE_ID,
      name: DEFAULT_LOCAL_WORKSPACE_NAME,
      path: paths.defaultWorkspacePath,
      branch: '',
    },
    paths,
    pathPolicy: rootResolution.pathPolicy,
  }
}

export function resolveLegacyAppBaseDir(): string {
  return resolveAppStorageBaseDir()
}

export function resolveLocalSpacePaths(input?: {
  config?: LocalSpaceConfig | null
  documentsPath?: string
}): ResolvedLocalSpacePaths {
  return buildDefaultLocalSpaceInfo(input).paths
}

export function resolveProfileAssetRoot(input?: {
  config?: LocalSpaceConfig | null
  legacyBaseDir?: string
}): string {
  const configuredRoot = normalizePath(process.env.HBS_PROFILE_ASSET_ROOT)
    ?? normalizePath(input?.config?.profileAssetRoot)
  if (configuredRoot) {
    return configuredRoot
  }

  return path.join(input?.legacyBaseDir ?? resolveLegacyAppBaseDir(), '.hongbaoshu', 'profiles', 'default')
}

export function ensureDefaultLocalSpace(input?: {
  config?: LocalSpaceConfig | null
  documentsPath?: string
}): EnsuredDefaultLocalSpace {
  const info = buildDefaultLocalSpaceInfo(input)
  const { paths } = info
  for (const directory of [
    paths.rootPath,
    paths.workspacesPath,
    paths.libraryPath,
    paths.exportsPath,
    paths.bootstrapPath,
    paths.defaultWorkspacePath,
  ]) {
    if (!existsSync(directory)) {
      mkdirSync(directory, { recursive: true })
    }
  }

  return {
    localSpace: info.localSpace,
    workspace: info.workspace,
    paths,
  }
}

export function describeDefaultLocalSpace(input?: {
  config?: LocalSpaceConfig | null
  documentsPath?: string
}): DefaultLocalSpaceInfo {
  return buildDefaultLocalSpaceInfo(input)
}
