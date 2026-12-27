// SPDX-License-Identifier: MPL-2.0

export const APP_BUILD_INFO_CHANNEL = 'app:build-info' as const

export interface AppBuildInfoDto {
  readonly version: string
  readonly packaged?: boolean
  readonly buildDate?: string
  readonly commit?: string
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u
const GIT_COMMIT_HEX_PATTERN = /^[0-9a-f]{7,40}$/iu

export function normalizeBuildDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!ISO_DATE_PATTERN.test(trimmed)) return undefined
  const timestamp = Date.parse(`${trimmed}T00:00:00Z`)
  if (!Number.isFinite(timestamp)) return undefined
  return new Date(timestamp).toISOString().slice(0, 10) === trimmed ? trimmed : undefined
}

export function normalizeBuildCommit(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!GIT_COMMIT_HEX_PATTERN.test(trimmed)) return undefined
  return trimmed.slice(0, 7).toLowerCase()
}

export function parseAppBuildInfo(raw: unknown): AppBuildInfoDto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.version !== 'string') return null
  const version = record.version.trim().replace(/^v/iu, '')
  if (!version) return null
  const buildDate = normalizeBuildDate(record.buildDate)
  const commit = normalizeBuildCommit(record.commit)
  return Object.freeze({
    version,
    ...(typeof record.packaged === 'boolean' ? { packaged: record.packaged } : {}),
    ...(buildDate ? { buildDate } : {}),
    ...(commit ? { commit } : {}),
  })
}

export function formatAppVersionDisplay(
  input:
    | {
      readonly version?: unknown
      readonly packaged?: boolean
      readonly buildDate?: unknown
      readonly commit?: unknown
    }
    | null
    | undefined,
  developmentLabel = 'dev',
): string {
  if (!input || typeof input.version !== 'string') return ''
  const cleanVersion = input.version.trim().replace(/^v/iu, '')
  if (!cleanVersion) return ''
  const label = input.packaged === false ? developmentLabel : `v${cleanVersion}`
  const buildDate = normalizeBuildDate(input.buildDate)
  const commit = normalizeBuildCommit(input.commit)
  const metadata = [buildDate, commit].filter((part): part is string => Boolean(part))
  return metadata.length > 0 ? `${label} (${metadata.join(' · ')})` : label
}
