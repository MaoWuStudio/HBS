// SPDX-License-Identifier: MPL-2.0
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

/** Installation inputs and receipts are portable; platform paths are interpreted by the Host. */
export type SkillPackageSource =
  | { kind: 'github'; repository: string; ref?: string; subdirectory?: string }
  | { kind: 'https'; url: string; subdirectory?: string; sha256?: string }
  | { kind: 'local'; path: string }

/** Portable lifecycle data shared by skill/plugin tools and the desktop inventory. */
export interface RetainedPackageSummary {
  readonly id: string
  readonly packageId: string
  readonly name: string
  readonly hasData?: boolean
  readonly managedSkill?: boolean
  readonly generation?: number
  readonly sourceStatus: 'bound' | 'unbound'
  readonly sourceDirectory?: string
  readonly packageSource?: SkillPackageSource
}

export interface SkillPackageOrigin {
  source: SkillPackageSource
  /** Stable source + selection identity, independent of download/staging paths and versions. */
  identity: string
  skillName: string
  selectedPath: string
  /** Explicit commit SHA when pinned, otherwise sha256 of the received archive. */
  resolvedRevision?: string
}
export type SkillManagementRequest =
  | { action: 'list' }
  | { action: 'install'; source: SkillPackageSource; skill?: string; enabled?: boolean }
  | { action: 'update'; installationId: string; ref?: string }
  | { action: 'set_enabled'; installationId: string; enabled: boolean }
  | { action: 'verify' | 'clear_data'; installationId: string }
  | { action: 'uninstall'; installationId: string; keepData?: boolean }

export interface InstalledSkillSummary {
  installationId: string
  skillId: string
  scope: 'system'
  name: string
  source: SkillPackageSource
  resolvedRevision?: string
  packageEnabled: boolean
  enabled: boolean
  contentDigest?: string
}
export interface SkillResourceEntry { path: string; bytes: number; sha256: string }
export interface SkillInstallationVerification {
  installed: boolean
  enabled: boolean
  discoverable: boolean
  readable: boolean
  integrity: 'verified' | 'changed'
  resources: SkillResourceEntry[]
  /** Installing files never proves that optional scripts/dependencies can execute. */
  execution: 'not_tested'
  read?: { id: string; scope: 'system' }
}
export interface SkillManagementResult {
  status: 'completed' | 'needs_input' | 'blocked' | 'cancelled' | 'failed' | 'partial' | 'completion_unknown'
  saved?: boolean
  message?: string
  installations?: InstalledSkillSummary[]
  retained?: readonly RetainedPackageSummary[]
  installation?: InstalledSkillSummary
  verification?: SkillInstallationVerification
  candidates?: { name: string; path: string; description: string }[]
}

export const MANAGE_SKILLS_TOOL_NAME = 'manage_skills'
export const MANAGE_SKILLS_DESCRIPTION = 'Install, enable, verify, update or uninstall a skill in the personal Host store. Sources: local directory, public GitHub repository or GitHub URL (with optional ref/subdirectory), or HTTPS ZIP archive. Use skill to select one skill when a repository contains multiple skills. list returns installed (including disabled) and retained installations; use installationId for subsequent actions. After installation, read instructions and supporting files via skills_list/skills_read. Uninstall retains user data unless keepData=false; clear_data removes retained Host-owned data.'

export function skillManagementToolParameters() {
  return { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['list', 'install', 'update', 'set_enabled', 'verify', 'uninstall', 'clear_data'] },
    keepData: { type: 'boolean', description: 'uninstall only: preserve existing plugin data by default. Set false when the user requests removal of that data. clear_data deletes data retained by an earlier uninstall; use the retained installationId from list.' },
    source: { type: 'object', additionalProperties: false, required: ['kind'], properties: {
      kind: { type: 'string', enum: ['github', 'https', 'local'] }, repository: { type: 'string', description: 'GitHub owner/repository or full GitHub URL.' },
      ref: { type: 'string', description: 'Branch, tag or commit; omitted uses the repository default branch.' },
      subdirectory: { type: 'string', description: 'Relative directory inside the repository or ZIP root.' }, url: { type: 'string' }, path: { type: 'string', description: 'Local directory explicitly selected for this installation.' },
    } },
    skill: { type: 'string', description: 'Skill name from SKILL.md. Omit only when the selected source contains one skill.' },
    enabled: { type: 'boolean', description: 'Installation defaults to enabled. set_enabled requires this field.' },
    installationId: { type: 'string', description: 'Host installation id returned by list or install.' },
    ref: { type: 'string', description: 'Optional GitHub ref for an explicit update of the same source.' },
  } } as const
}

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('skill_management_invalid')
  return value as Record<string, unknown>
}
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && !/[\0\r\n]/u.test(value)
const opt = <T>(value: T | null | undefined): T | undefined => (value === null ? undefined : value)
function keys(value: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('skill_management_field_invalid')
}
export function skillResourcePath(value: unknown): string {
  if (!text(value) || /[\\:\0?#]/u.test(value)) throw new Error('skill_resource_path_invalid')
  const trimmed = value.trim()
  if (trimmed.startsWith('/')) throw new Error('skill_resource_path_invalid')
  const normalized = trimmed.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  if (!normalized || normalized.startsWith('/') || normalized.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('skill_resource_path_invalid')
  }
  return normalized
}

function parseGitHubRepositorySpec(
  rawRepository: string,
  explicitRef?: string,
  explicitSubdirectory?: string,
): Extract<SkillPackageSource, { kind: 'github' }> {
  let cleaned = rawRepository.trim()
  if (/^https?:\/\/github\.com\//iu.test(cleaned)) {
    const parsedUrl = parseRuntimeUrl(cleaned)
    if (!parsedUrl || parsedUrl.username || parsedUrl.password) throw new Error('skill_source_invalid')
    cleaned = parsedUrl.pathname.replace(/^\/+/u, '')
  } else if (/^github\.com\//iu.test(cleaned)) {
    cleaned = cleaned.slice('github.com/'.length).split(/[?#]/u, 1)[0] ?? ''
  }
  cleaned = cleaned.replace(/\/+$/u, '')
  const segments = cleaned.split('/')
  if (segments.length < 2) throw new Error('skill_source_invalid')
  const owner = segments[0] ?? ''
  const repo = (segments[1] ?? '').replace(/\.git$/iu, '')
  if (
    !owner || !repo
    || owner === '.' || owner === '..' || repo === '.' || repo === '..'
    || !/^[a-z0-9_.-]+$/iu.test(owner)
    || !/^[a-z0-9_.-]+$/iu.test(repo)
  ) {
    throw new Error('skill_source_invalid')
  }

  let urlRef: string | undefined
  let urlSubdirectory: string | undefined
  if (segments.length > 2) {
    const mode = segments[2]
    if ((mode !== 'tree' && mode !== 'blob') || segments.length < 4) {
      throw new Error('skill_source_invalid')
    }
    let rest: string[]
    try {
      rest = segments.slice(3).map(part => decodeURIComponent(part))
    } catch {
      throw new Error('skill_source_invalid')
    }
    if (rest.some(part => !part || part === '..')) {
      throw new Error('skill_source_invalid')
    }
    rest = rest.filter(part => part !== '.')
    if (rest.length === 0) throw new Error('skill_source_invalid')
    if (mode === 'blob') {
      const leaf = rest[rest.length - 1]?.toLowerCase() ?? ''
      if (['skill.md', 'plugin.json', 'mcp.json', '.mcp.json', 'marketplace.json', 'extension.json'].includes(leaf)) {
        rest = rest.slice(0, -1)
        if (rest[rest.length - 1] && ['.hbs', '.claude-plugin', '.codex-plugin', '.cursor-plugin', '.plugin'].includes(rest[rest.length - 1].toLowerCase())) {
          rest = rest.slice(0, -1)
        }
      }
      if (rest.length === 0) throw new Error('skill_source_invalid')
    }
    const joinedRest = rest.join('/')
    if (explicitRef && (joinedRest === explicitRef || joinedRest.startsWith(`${explicitRef}/`))) {
      urlRef = explicitRef
      const remainder = joinedRest.slice(explicitRef.length).replace(/^\/+/u, '')
      urlSubdirectory = remainder || undefined
    } else {
      urlRef = rest[0]
      urlSubdirectory = rest.length > 1 ? rest.slice(1).join('/') : undefined
    }
  }

  const finalRef = explicitRef ?? urlRef
  const finalSubdir = explicitSubdirectory ?? urlSubdirectory
  if (finalRef !== undefined && (!text(finalRef) || finalRef.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('skill_source_invalid')
  }
  return {
    kind: 'github',
    repository: `${owner}/${repo}`.toLowerCase(),
    ...(finalRef === undefined ? {} : { ref: finalRef.trim() }),
    ...(finalSubdir === undefined ? {} : { subdirectory: skillResourcePath(finalSubdir) }),
  }
}

export function parseSkillPackageSource(value: unknown): SkillPackageSource {
  if (typeof value === 'string' && /^https?:\/\/github\.com\//iu.test(value.trim())) {
    return parseGitHubRepositorySpec(value)
  }
  const row = record(value)
  if (row.kind === 'local') {
    keys(row, ['kind', 'path'])
    if (!text(row.path)) throw new Error('skill_source_invalid')
    return { kind: 'local', path: row.path }
  }
  if (row.kind === 'github') {
    keys(row, ['kind', 'repository', 'ref', 'subdirectory'])
    const ref = opt(row.ref)
    const subdirectory = opt(row.subdirectory)
    if (!text(row.repository) || (ref !== undefined && !text(ref))) throw new Error('skill_source_invalid')
    const explicitSubdir = subdirectory === undefined ? undefined : skillResourcePath(subdirectory)
    return parseGitHubRepositorySpec(row.repository, ref, explicitSubdir)
  }
  if (row.kind === 'https') {
    keys(row, ['kind', 'url', 'subdirectory', 'sha256'])
    const subdirectory = opt(row.subdirectory)
    const url = typeof row.url === 'string' ? parseRuntimeUrl(row.url.trim()) : null
    if (!url || url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) throw new Error('skill_source_invalid')
    if (url.hostname.toLowerCase() === 'github.com') {
      const parts = url.pathname.split('/').filter(Boolean)
      const isRepoOrTreeUrl = (parts.length === 2 && !/\.zip$/iu.test(parts[1] ?? ''))
        || (parts.length >= 4 && (parts[2] === 'tree' || parts[2] === 'blob'))
      if (isRepoOrTreeUrl) {
        if (row.sha256 !== undefined) throw new Error('skill_source_invalid')
        const explicitSubdir = subdirectory === undefined ? undefined : skillResourcePath(subdirectory)
        return parseGitHubRepositorySpec(url.toString(), undefined, explicitSubdir)
      }
    }
    if (row.sha256 !== undefined && (typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256))) throw new Error('skill_source_invalid')
    return { kind: 'https', url: (row.url as string).trim(), ...(typeof row.sha256 === 'string' ? { sha256: row.sha256 } : {}), ...(subdirectory === undefined ? {} : { subdirectory: skillResourcePath(subdirectory) }) }
  }
  throw new Error('skill_source_invalid')
}
export function parseSkillPackageOrigin(value: unknown): SkillPackageOrigin {
  const row = record(value)
  const resolvedRevision = opt(row.resolvedRevision)
  if (!text(row.identity) || !/^[a-f0-9]{64}$/u.test(row.identity) || !text(row.skillName)
    || row.skillName === '.' || row.skillName === '..' || /[/\\:\0]/u.test(row.skillName)
    || (resolvedRevision !== undefined && !text(resolvedRevision))) throw new Error('skill_origin_invalid')
  return { source: parseSkillPackageSource(row.source), identity: row.identity, skillName: row.skillName,
    selectedPath: row.selectedPath === '' ? '' : skillResourcePath(row.selectedPath),
    ...(resolvedRevision === undefined ? {} : { resolvedRevision }) }
}
export function parseSkillManagementRequest(value: unknown): SkillManagementRequest {
  const row = record(value), action = row.action
  if (action === 'list') { keys(row, ['action']); return { action } }
  if (action === 'install') {
    keys(row, ['action', 'source', 'skill', 'enabled'])
    const skill = opt(row.skill)
    const enabled = opt(row.enabled)
    if ((skill !== undefined && !text(skill)) || (enabled !== undefined && typeof enabled !== 'boolean')) throw new Error('skill_management_invalid')
    return { action, source: parseSkillPackageSource(row.source), ...(skill === undefined ? {} : { skill }), ...(enabled === undefined ? {} : { enabled }) }
  }
  if (!text(row.installationId)) throw new Error('skill_installation_required')
  if (action === 'set_enabled') {
    keys(row, ['action', 'installationId', 'enabled'])
    if (typeof row.enabled !== 'boolean') throw new Error('skill_management_invalid')
    return { action, installationId: row.installationId, enabled: row.enabled }
  }
  if (action === 'update') {
    keys(row, ['action', 'installationId', 'ref'])
    const ref = opt(row.ref)
    if (ref !== undefined && !text(ref)) throw new Error('skill_management_invalid')
    return { action, installationId: row.installationId, ...(ref === undefined ? {} : { ref }) }
  }
  if (action === 'uninstall') {
    keys(row, ['action', 'installationId', 'keepData'])
    const keepData = opt(row.keepData)
    if (keepData !== undefined && typeof keepData !== 'boolean') throw new Error('skill_management_invalid')
    return { action, installationId: row.installationId, ...(keepData === undefined ? {} : { keepData }) }
  }
  if (action === 'verify' || action === 'clear_data') { keys(row, ['action', 'installationId']); return { action, installationId: row.installationId } }
  throw new Error('skill_management_action_invalid')
}
