// SPDX-License-Identifier: MPL-2.0

import { spawnSync } from 'node:child_process'

export interface BuildMetadata {
  readonly buildDate: string
  readonly commit: string
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u
const GIT_COMMIT_HEX_PATTERN = /^[0-9a-f]{7,40}$/iu

function validIsoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!ISO_DATE_PATTERN.test(trimmed)) return undefined
  const timestamp = Date.parse(`${trimmed}T00:00:00Z`)
  if (!Number.isFinite(timestamp)) return undefined
  return new Date(timestamp).toISOString().slice(0, 10) === trimmed ? trimmed : undefined
}

function validShortCommit(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!GIT_COMMIT_HEX_PATTERN.test(trimmed)) return undefined
  return trimmed.slice(0, 7).toLowerCase()
}

function resolveBuildDate(env: NodeJS.ProcessEnv, now: Date): string {
  const explicit = validIsoDate(env.HBS_BUILD_DATE)
  if (explicit) return explicit
  if (env.SOURCE_DATE_EPOCH && /^\d+$/u.test(env.SOURCE_DATE_EPOCH.trim())) {
    const epochMs = Number(env.SOURCE_DATE_EPOCH.trim()) * 1000
    if (Number.isFinite(epochMs)) {
      return new Date(epochMs).toISOString().slice(0, 10)
    }
  }
  return now.toISOString().slice(0, 10)
}

function resolveGitCommit(repositoryRoot: string, env: NodeJS.ProcessEnv): string {
  const explicit = validShortCommit(env.HBS_BUILD_COMMIT) ?? validShortCommit(env.GITHUB_SHA)
  if (explicit) return explicit
  try {
    const result = spawnSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      windowsHide: true,
    })
    if (result.status === 0 && typeof result.stdout === 'string') {
      return validShortCommit(result.stdout) ?? ''
    }
  } catch {
    // Source archives without a Git checkout build cleanly without commit metadata.
  }
  return ''
}

export function resolveBuildMetadata(
  repositoryRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): BuildMetadata {
  return Object.freeze({
    buildDate: resolveBuildDate(env, now),
    commit: resolveGitCommit(repositoryRoot, env),
  })
}
