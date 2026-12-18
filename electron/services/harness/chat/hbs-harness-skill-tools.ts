// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { assertObjectJsonSchema, type HarnessToolResolver, type JsonValue } from '@hongbaoshu/harness-core'
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import { SKILL_TOOL_NAMES, SKILL_TOOL_DESCRIPTIONS, skillToolParameters } from '@shared/assets/skillToolContract'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { availableChatSkills, describeChatSkill, executeSkillDiscovery, SkillLookupError } from '../../assets/skill-discovery'
import { getExtensionManager } from '../../extensions/extension-manager-instance'
import { diagnosticKey } from '../runtime-events/diagnostic-events'
import { recordDiagnostic } from '../runtime-events/diagnostic-journal'
import { skillResourcePath } from '@shared/contracts/skillManagement'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { createHbsHarnessToolResolver, type HbsHarnessToolHostOutcome } from './hbs-harness-tool-resolver'
import { getDocumentRuntimeService, isManagedDocumentSkill, type DocumentRuntimeReady } from '../../workspace/files/document-runtime'

function readBuiltinSkillResource(
  metadata: Record<string, unknown> | undefined,
  normalizedResource: string,
): { path: string; content: string; bytes: number; sha256: string } {
  if (normalizedResource === 'SKILL.md' && typeof metadata?.body === 'string') {
    const content = metadata.body
    return {
      path: 'SKILL.md',
      content,
      bytes: Buffer.byteLength(content, 'utf8'),
      sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    }
  }
  const resources = metadata?.resources
  if (resources && typeof resources === 'object' && !Array.isArray(resources)) {
    const content = (resources as Record<string, unknown>)[normalizedResource]
    if (typeof content === 'string') {
      return {
        path: normalizedResource,
        content,
        bytes: Buffer.byteLength(content, 'utf8'),
        sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
      }
    }
  }
  throw new Error(`Builtin skill resource not found: ${normalizedResource}`)
}

export interface HbsHarnessSkillToolOptions {
  sessionId: string
  turnId: string
  runtimeAuthorityGeneration: number
  inventory: () => Promise<AssetInventoryResult>
  allowedSkillIds?: () => readonly string[]
  toolNames?: readonly typeof SKILL_TOOL_NAMES[number][]
  signal?: AbortSignal
  /** Host-bound workspace; used only to reuse hash-verified document package archives. */
  workspacePath?: string
}

export function createHbsHarnessSkillToolResolver(input: HbsHarnessSkillToolOptions): HarnessToolResolver {
  return createHbsHarnessToolResolver({ sessionId: input.sessionId, turnId: input.turnId,
    registrations: SKILL_TOOL_NAMES.filter(name => !input.toolNames || input.toolNames.includes(name)).map(name => {
      const inputSchema = skillToolParameters(name)
      assertObjectJsonSchema(inputSchema)
      return { capabilityId: getCanonicalToolRegistryEntry(name)!.capabilityId,
        definition: { name, description: SKILL_TOOL_DESCRIPTIONS[name], inputSchema }, concurrency: 'parallel_safe' }
    }),
    executionPort: { execute: async (request): Promise<HbsHarnessToolHostOutcome> => {
      const assertCurrent = () => {
        request.signal.throwIfAborted()
        input.signal?.throwIfAborted()
        if (getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration) throw new Error('Skill read belongs to a retired session turn.')
      }
      try {
        assertCurrent()
        const all = await input.inventory()
        const allowed = input.allowedSkillIds?.()
        const inventory = allowed ? { ...all, assets: all.assets.filter(item => item.kind === 'skill' && allowed.includes(item.asset.id)) } : all
        assertCurrent()
        const args = { ...request.arguments }
        const resource = args.resource === null ? undefined : args.resource
        if ('resource' in args) delete args.resource
        if (resource !== undefined) {
          if (request.toolName !== 'skills_read') throw new Error('Skill resources are read through skills_read.')
          skillResourcePath(resource)
        }
        const result = executeSkillDiscovery(inventory, request.toolName as typeof SKILL_TOOL_NAMES[number], args, allowed !== undefined)
        let payload: unknown = result
        if (request.toolName === 'skills_read' && 'id' in result) {
          recordDiagnostic({ kind: 'skill_resolved', session: diagnosticKey(request.sessionId),
            turn: diagnosticKey(request.sessionId, request.turnId), call: diagnosticKey(request.callId),
            modelTurn: request.modelTurn, scope: result.scope, selector: result.id, alias: args.id !== result.id })
          const entry = availableChatSkills(inventory, result.scope).find(item => item.asset.id === result.id)!
          if (resource !== undefined && entry.asset.metadata?.sourceKind === 'builtin') {
            const file = readBuiltinSkillResource(entry.asset.metadata, skillResourcePath(resource))
            payload = { ...describeChatSkill(entry), resource: file }
          } else if (resource !== undefined || entry.asset.metadata?.managedSkill === true) {
            const installationId = entry.asset.metadata?.extensionId, localId = entry.asset.metadata?.extensionSkillId
            if (typeof installationId !== 'string' || typeof localId !== 'string') throw new Error('Resource reads require an installed plugin skill; use the existing file tools for local skill files.')
            const file = await getExtensionManager().readSkillResource(installationId, localId, resource === undefined ? 'SKILL.md' : skillResourcePath(resource), request.signal)
            assertCurrent()
            if (input.allowedSkillIds && !input.allowedSkillIds().includes(result.id)) throw new Error('秘书技能授权已变更。')
            if (!availableChatSkills(await input.inventory(), result.scope).some(item => item.asset.id === result.id)) throw new Error('The skill was disabled or removed while reading.')
            if (resource !== undefined) payload = { ...describeChatSkill(entry), resource: file }
          }
        }
        let documentRuntime: DocumentRuntimeReady | { status: 'failed'; message: string } | undefined
        if (request.toolName === 'skills_read' && resource === undefined && 'id' in result && isManagedDocumentSkill(result.id, result.scope)) {
          const preparation = getDocumentRuntimeService().prepareForSkill(result.id, input.workspacePath)
          documentRuntime = await new Promise<Awaited<typeof preparation> | { status: 'failed'; message: string }>((resolve, reject) => {
            const abort = () => reject(new Error('已取消等待文档运行环境；HBS 会保留共享准备任务。'))
            request.signal.addEventListener('abort', abort, { once: true })
            input.signal?.addEventListener('abort', abort, { once: true })
            if (request.signal.aborted || input.signal?.aborted) abort()
            void preparation.then(resolve, error => resolve({ status: 'failed', message: error instanceof Error ? error.message : String(error) }))
              .finally(() => { request.signal.removeEventListener('abort', abort); input.signal?.removeEventListener('abort', abort) })
          })
          assertCurrent()
        }
        if (input.allowedSkillIds && request.toolName === 'skills_read' && 'id' in result && !input.allowedSkillIds().includes(result.id)) throw new Error('秘书技能授权已变更。')
        const text = JSON.stringify({ ...(payload as Record<string, unknown>), ...(documentRuntime ? { documentRuntime } : {}) })
        return { status: 'completed', content: [{ type: 'text', text }], programData: JSON.parse(text) as JsonValue }
      } catch (error) {
        return { status: request.signal.aborted || input.signal?.aborted ? 'cancelled' : 'failed', retryable: false,
          reasonCode: error instanceof SkillLookupError ? error.code : 'skill_discovery_failed',
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
      }
    } },
  })
}
