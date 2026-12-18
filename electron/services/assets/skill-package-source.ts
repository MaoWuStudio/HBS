// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import type { SkillPackageOrigin, SkillPackageSource } from '@shared/contracts/skillManagement'
import { copyExtensionBundle, inspectExtensionBundle, isMissingExtensionFile, readExtensionText, requireExtensionDirectory } from '../extensions/extension-files'
import { readPortableSkill } from '../extensions/extension-package'
import { preparePackageSource } from '../extensions/package-source'
import type { FetchPort } from '../tools/mcp/mcp-remote-http'

export interface PreparedSkillPackage {
  directory: string
  origin: SkillPackageOrigin
  contentDigest: string
  fileCount: number
  description: string
  cleanup(): Promise<void>
}
export class SkillSelectionRequired extends Error {
  constructor(readonly candidates: { name: string; path: string; description: string }[]) { super('skill_selection_required') }
}

export async function prepareSkillPackage(input: {
  source: SkillPackageSource
  skill?: string
  stagingRoot: string
  signal?: AbortSignal
  fetchPort?: FetchPort
  assertLocalRead?: (absolutePath: string) => void
}): Promise<PreparedSkillPackage> {
  input.signal?.throwIfAborted()
  const { source, repositoryRoot, base, temporary, resolvedRevision, cleanup } = await preparePackageSource(input)
  try {
    const candidates: { name: string; path: string; description: string; raw: string; directory: string; version: string }[] = []
    const assertRead = source.kind === 'local' ? input.assertLocalRead : undefined
    const consider = async (directory: string, nested?: string) => {
      let raw: string
      assertRead?.(path.join(directory, 'SKILL.md'))
      try { raw = await readExtensionText(directory, 'SKILL.md') } catch (error) { if (isMissingExtensionFile(error)) return; throw error }
      const skill = readPortableSkill(raw, nested)
      const metadata = skill.fields.metadata && typeof skill.fields.metadata === 'object' ? skill.fields.metadata as Record<string, unknown> : {}
      const relative = path.relative(repositoryRoot, directory).split(path.sep).join('/')
      candidates.push({ name: skill.name, path: relative, description: skill.description, raw, directory,
        version: typeof metadata.version === 'string' ? metadata.version : '' })
    }
    let firstNestedError: unknown
    await consider(base)
    if (!candidates.length) {
      const skills = path.join(base, 'skills')
      try {
        await requireExtensionDirectory(skills)
        assertRead?.(skills)
        for (const entry of await fs.readdir(skills, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          input.signal?.throwIfAborted()
          try {
            await consider(path.join(skills, entry.name), entry.name)
          } catch (error) {
            if (input.skill && entry.name === input.skill) throw error
            firstNestedError ??= error
          }
        }
      } catch (error) { if (!isMissingExtensionFile(error)) throw error }
    }
    const matching = input.skill ? candidates.filter(candidate => candidate.name === input.skill) : candidates
    if (!matching.length) {
      if (firstNestedError) throw firstNestedError
      throw new Error('skill_source_skill_not_found')
    }
    if (matching.length !== 1) throw new SkillSelectionRequired(matching.map(({ name, path, description }) => ({ name, path, description })))
    const chosen = matching[0]
    const sourceKey = source.kind === 'github' ? ['github', source.repository, chosen.path] : source.kind === 'https' ? ['https', source.url, chosen.path] : ['local', process.platform === 'win32' ? chosen.directory.toLowerCase() : chosen.directory]
    const identity = createHash('sha256').update(JSON.stringify(sourceKey)).digest('hex')
    const origin: SkillPackageOrigin = { source, identity, skillName: chosen.name, selectedPath: chosen.path, ...(resolvedRevision ? { resolvedRevision } : {}) }
    const directory = path.join(temporary, 'package'), selectedDirectory = path.join(directory, 'skills', chosen.name)
    await copyExtensionBundle(chosen.directory, selectedDirectory, input.signal, assertRead)
    for (const license of ['LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
      try { assertRead?.(path.join(repositoryRoot, license)); const content = await readExtensionText(repositoryRoot, license); await fs.writeFile(path.join(directory, license), content, { flag: 'wx' }) }
      catch (error) { if (!isMissingExtensionFile(error)) throw error }
    }
    await fs.writeFile(path.join(directory, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: `skill.${identity.slice(0,48)}`,
      version: chosen.version, description: chosen.description, extensions: { 'com.hongbaoshu': { schemaVersion: 1, displayName: chosen.name } } }, null, 2), { flag: 'wx' })
    const inspected = await inspectExtensionBundle(directory, undefined, input.signal)
    return { directory, origin, contentDigest: inspected.contentDigest, fileCount: inspected.files.length, description: chosen.description, cleanup }
  } catch (error) { await cleanup(); throw error }
}
