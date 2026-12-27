// SPDX-License-Identifier: MPL-2.0

import {
  formatAppVersionDisplay,
  normalizeBuildCommit,
  normalizeBuildDate,
  type AppBuildInfoDto,
} from '@shared/app/appBuildInfo'

declare const __HBS_BUILD_DATE__: string | undefined
declare const __HBS_BUILD_COMMIT__: string | undefined

export interface ResolveHostAppBuildInfoOptions {
  readonly version: string
  readonly env?: NodeJS.ProcessEnv
  readonly injectedBuildDate?: unknown
  readonly injectedCommit?: unknown
}

export function resolveHostAppBuildInfo({
  version,
  env = process.env,
  injectedBuildDate = typeof __HBS_BUILD_DATE__ === 'string' ? __HBS_BUILD_DATE__ : undefined,
  injectedCommit = typeof __HBS_BUILD_COMMIT__ === 'string' ? __HBS_BUILD_COMMIT__ : undefined,
}: ResolveHostAppBuildInfoOptions): AppBuildInfoDto {
  const cleanVersion = version.trim().replace(/^v/iu, '')
  const buildDate = normalizeBuildDate(env.HBS_BUILD_DATE) ?? normalizeBuildDate(injectedBuildDate)
  const commit = normalizeBuildCommit(env.HBS_BUILD_COMMIT)
    ?? normalizeBuildCommit(env.GITHUB_SHA)
    ?? normalizeBuildCommit(injectedCommit)

  return Object.freeze({
    version: cleanVersion,
    ...(buildDate ? { buildDate } : {}),
    ...(commit ? { commit } : {}),
  })
}

export function formatHostStartupDiagnosticBanner(
  buildInfo: AppBuildInfoDto,
  options: {
    readonly isPackaged: boolean
    readonly platform?: NodeJS.Platform
    readonly arch?: string
  },
): string {
  const versionDisplay = formatAppVersionDisplay({ ...buildInfo, packaged: options.isPackaged })
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  return `[Main] HBS ${versionDisplay} ready (packaged=${options.isPackaged}, platform=${platform}-${arch})`
}
