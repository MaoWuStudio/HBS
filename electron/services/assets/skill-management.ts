// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { parseSkillManagementRequest, type InstalledSkillSummary, type SkillInstallationVerification, type SkillManagementResult } from '@shared/contracts/skillManagement'
import type { SettingsExecutionContext } from '../config/app-settings-service'
import type { ExtensionManager } from '../extensions/extension-manager'
import { ExtensionOperationError } from '../extensions/extension-manifest'
import { readSkillEnablementState, setSkillEnabledOverride } from './skill-presentation-store'
import { availableChatSkills, readChatSkill } from './skill-discovery'
import { prepareSkillPackage, SkillSelectionRequired, type PreparedSkillPackage } from './skill-package-source'
import type { FetchPort } from '../tools/mcp/mcp-remote-http'

export interface SkillManagementContext extends SettingsExecutionContext {
  workspacePath?: string | null
  assertLocalRead?: (absolutePath: string) => void
}
const skillId = (installation: InstalledExtension) => `extension:${installation.packageId}:${installation.skillOrigin!.skillName}`
export class SkillManagementService {
  constructor(private readonly ports: {
    manager: () => ExtensionManager
    stagingRoot: string
    inventory: (context: SkillManagementContext) => Promise<AssetInventoryResult>
    changed: () => void | Promise<void>
    fetchPort?: FetchPort
  }) {}

  private async summary(installation: InstalledExtension): Promise<InstalledSkillSummary> {
    const origin = installation.skillOrigin!
    const state = await readSkillEnablementState().catch(() => null), id = skillId(installation)
    return { installationId: installation.id, skillId: id, scope: 'system', name: origin.skillName, source: origin.source,
      ...(origin.resolvedRevision ? { resolvedRevision: origin.resolvedRevision } : {}), packageEnabled: installation.enabled,
      enabled: installation.enabled && (state ? (state.skills[id]?.enabled ?? true) : true), contentDigest: installation.contentDigest }
  }
  private async verify(installationId: string, context: SkillManagementContext): Promise<{ installation: InstalledSkillSummary; verification: SkillInstallationVerification }> {
    const checked = await this.ports.manager().inspectSkillPackage(installationId, context.signal)
    const installation = await this.summary(checked.installation)
    const inventory = await this.ports.inventory(context)
    context.assertCurrent()
    const entry = availableChatSkills(inventory).find(item => item.asset.id === installation.skillId)
    let readable = false
    if (entry && checked.integrity === 'verified') { readChatSkill(entry); await this.ports.manager().readSkillResource(installationId, checked.origin.skillName, 'SKILL.md', context.signal); readable = true }
    return { installation, verification: { installed: true, enabled: installation.enabled, discoverable: Boolean(entry), readable,
      integrity: checked.integrity, resources: checked.resources, execution: 'not_tested', ...(readable ? { read: { id: installation.skillId, scope: 'system' } as const } : {}) } }
  }

  async execute(raw: unknown, context: SkillManagementContext): Promise<SkillManagementResult> {
    let prepared: PreparedSkillPackage | undefined, saved = false, mutationStarted = false, clearingData = false
    let before: InstalledExtension | undefined, installationId: string | undefined
    const manager = this.ports.manager()
    const run = async (): Promise<SkillManagementResult> => {
      try {
        context.assertCurrent()
        const input = parseSkillManagementRequest(structuredClone(raw))
        const snapshot = await manager.list(), installed = snapshot.extensions
        if (input.action === 'list') return { status: 'completed', installations: await Promise.all(installed.filter(item => item.skillOrigin).map(item => this.summary(item))), retained: snapshot.retained?.filter(item => item.managedSkill) }
        if (input.action === 'clear_data') {
          const retained = snapshot.retained?.find(item => item.id === input.installationId && item.managedSkill)
          if (!retained) throw new Error('skill_retained_data_not_found')
          installationId = retained.id
          const review = await context.approve([{ key: 'skills', label: '清除技能保留数据', before: JSON.parse(JSON.stringify(retained)), after: { action: 'clear_data', installationId: retained.id } }], false)
          if (!review.approved) return { status: review.status === 'cancelled' ? 'cancelled' : 'blocked', saved: false, message: review.message }
          mutationStarted = true
          clearingData = true
          await manager.clearData(retained.id, { expectedGeneration: retained.generation, assertCurrent: context.assertCurrent, onCommitted: () => { saved = true } })
          await this.ports.changed()
          return { status: 'completed', saved: true, message: '技能保留数据已清除；工作区源文件和会话历史保留。' }
        }
        if ('installationId' in input) {
          installationId = input.installationId
          before = installed.find(item => item.id === input.installationId && item.skillOrigin)
          if (!before) throw new Error('skill_managed_installation_not_found')
        }
        if (input.action === 'verify') return { status: 'completed', ...await this.verify(input.installationId, context) }
        if (input.action === 'install' || input.action === 'update') {
          let source = input.action === 'install' ? input.source : before!.skillOrigin!.source
          if (input.action === 'update' && input.ref !== undefined) {
            if (source.kind !== 'github') throw new Error('skill_update_ref_requires_github')
            source = { ...source, ref: input.ref }
          }
          prepared = await prepareSkillPackage({ source, skill: input.action === 'install' ? input.skill : before!.skillOrigin!.skillName,
            stagingRoot: this.ports.stagingRoot, signal: context.signal, fetchPort: this.ports.fetchPort, assertLocalRead: context.assertLocalRead })
          context.assertCurrent()
          if (input.action === 'install') {
            const existing = installed.find(item => item.skillOrigin?.identity === prepared!.origin.identity && item.skillOrigin.skillName === prepared!.origin.skillName)
            if (existing) return { status: 'completed', saved: false, message: '技能已经安装；启用或更新请使用对应操作。', ...await this.verify(existing.id, context) }
          } else if (before!.skillOrigin!.identity !== prepared.origin.identity) throw new Error('skill_update_source_changed')
        }
        const previousEnablement = input.action === 'install' || input.action === 'set_enabled' ? await readSkillEnablementState() : null
        const previousOverride = before ? previousEnablement?.skills[skillId(before)] : undefined
        if (before && previousEnablement?.invalidSkillIds.has(skillId(before))) throw new Error('skill_enablement_entry_invalid')
        const review = await context.approve([{ key: 'skills', label: '技能管理',
          before: before ? JSON.parse(JSON.stringify(await this.summary(before))) : null,
          after: JSON.parse(JSON.stringify({ ...input, target: 'personal', ...(prepared ? { origin: prepared.origin, contentDigest: prepared.contentDigest, fileCount: prepared.fileCount } : {}) })),
        }], false)
        if (!review.approved) return { status: review.status === 'cancelled' ? 'cancelled' : 'blocked', saved: false, message: review.message }
        context.assertCurrent()
        if (before) {
          const current = (await manager.list()).extensions.find(item => item.id === before!.id)
          if (
            !current
            || current.id !== before.id
            || current.generation !== before.generation
            || current.contentDigest !== before.contentDigest
            || current.enabled !== before.enabled
          ) throw new Error('skill_installation_changed_since_review')
          if (input.action === 'set_enabled') {
            const enablement = await readSkillEnablementState()
            const id = skillId(before)
            if (enablement.invalidSkillIds.has(id) || JSON.stringify(enablement.skills[id]) !== JSON.stringify(previousOverride)) throw new Error('skill_installation_changed_since_review')
          }
        }
        if (prepared) {
          mutationStarted = true
          const installed = await manager.installSkillPackage(prepared.directory, { origin: prepared.origin, contentDigest: prepared.contentDigest,
            enabled: input.action === 'install' ? input.enabled ?? true : undefined, updateId: input.action === 'update' ? input.installationId : undefined,
            expectedGeneration: before?.generation, signal: context.signal, assertCurrent: context.assertCurrent,
            onCommitted: id => { saved = true; installationId = id } })
          saved = true; installationId = installed.id
          if (input.action === 'install') {
            context.assertCurrent()
            const enabled = input.enabled ?? true
            if (installed.enabled !== enabled) await manager.setEnabled(installed.id, enabled, { expectedGeneration: installed.generation, assertCurrent: context.assertCurrent })
            await setSkillEnabledOverride(skillId(installed), enabled, { value: previousEnablement?.skills[skillId(installed)] })
          }
        } else if (input.action === 'set_enabled') {
          mutationStarted = true
          await manager.setEnabled(input.installationId, input.enabled, { expectedGeneration: before!.generation, assertCurrent: context.assertCurrent, onCommitted: () => { saved = true } })
          saved = true; context.assertCurrent()
          await setSkillEnabledOverride(skillId(before!), input.enabled, { value: previousOverride })
        } else if (input.action === 'uninstall') {
          mutationStarted = true
          await manager.uninstall(input.installationId, { keepData: input.keepData, expectedGeneration: before!.generation, assertCurrent: context.assertCurrent, onCommitted: () => { saved = true } })
          saved = true
        }
        await this.ports.changed()
        if (input.action === 'uninstall') {
          const retained = (await manager.list()).retained?.filter(item => item.id === input.installationId)
          return { status: 'completed', saved: true, retained, message: retained?.some(item => item.hasData) ? '技能已卸载；用户数据已保留，可用 clear_data 清除。' : '技能已卸载，没有保留的插件用户数据。' }
        }
        context.assertCurrent()
        return { status: 'completed', saved, ...await this.verify(installationId!, context) }
      } catch (error) {
        if (clearingData && !saved) return { status: 'completion_unknown', message: `数据清理未完成，请先 list 核对保留状态。${error instanceof Error ? error.message : String(error)}` }
        if (error instanceof SkillSelectionRequired) return { status: 'needs_input', saved: false, message: error.message, candidates: error.candidates }
        if (mutationStarted && !saved) {
          try {
            const current = (await manager.list()).extensions.find(item => installationId ? item.id === installationId : item.skillOrigin?.identity === prepared?.origin.identity && item.skillOrigin?.skillName === prepared?.origin.skillName)
            if (!before && current && error instanceof ExtensionOperationError && error.code === 'already_installed') {
              return { status: 'completed', saved: false, message: '同一技能已经由另一操作安装；返回当前状态。', ...await this.verify(current.id, context) }
            }
            const changed = before ? !current || current.contentDigest !== before.contentDigest || current.enabled !== before.enabled
              || JSON.stringify(current.skillOrigin) !== JSON.stringify(before.skillOrigin) : Boolean(current)
            if (changed) return { status: 'completion_unknown', message: '安装记录发生变化，但本次提交未获得确认；请先 list/verify 核对，不要重复提交。' }
          } catch { return { status: 'completion_unknown', message: '安装状态暂时无法读取；请先 list/verify 核对，不要重复提交。' } }
        }
        const message = error instanceof Error ? error.message : 'skill_management_failed'
        return { status: saved ? 'partial' : context.signal?.aborted ? 'cancelled' : 'failed', saved, message,
          ...(installationId ? { installations: await manager.list().then(state => Promise.all(state.extensions.filter(item => item.id === installationId && item.skillOrigin).map(item => this.summary(item)))).catch(() => []) } : {}) }
      }
    }
    const outcome = await run()
    try { await prepared?.cleanup() }
    catch { return { ...outcome, status: outcome.status === 'completed' ? 'partial' : outcome.status,
      message: `${outcome.message ?? ''} 临时技能材料未能清理；安装状态以上述 saved 和 verification 为准。`.trim() } }
    return outcome
  }
}

let service: SkillManagementService | undefined
export function installSkillManagementService(value: SkillManagementService) { service = value; return () => { if (service === value) service = undefined } }
export function currentSkillManagementService() { return service }
