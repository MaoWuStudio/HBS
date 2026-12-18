// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { ensureBrowserControlPlugin } from './browser-control-plugin'
import { installBrowserWorkbenchHost, type BrowserWorkbenchService } from './browser-workbench-service'
import { installBrowserAccountWorkflow, type BrowserAccountWorkflow } from './browser-account-workflow'
import { createHbsHarnessWorkspaceRuntimeToolBinding } from '../harness/chat/hbs-harness-workspace-runtime-tools'
import { createHbsTurnPermissionState } from '../tools/permissions/test-support/create-turn-permission-state'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../workspace/files/workspace-filesystem-authority-port'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { createDirectApiHostToolRuntimeHost } from '../harness/runtime-control/direct-api-host-tool-runtime-host'
import { installDirectApiHostToolRuntimePort } from '../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import type { HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import { createSession } from '../persistence/database/app-database'
import { captureHbsSessionSecurityInstanceSnapshot } from '../tools/permissions/session-security-instance'

/** Actual registered tool and Main-issued grants; no real Provider or user profile. */
export async function runBrowserAccountToolFixture(browser: BrowserWorkbenchService, accounts: BrowserAccountWorkflow, accountId: string, directory: string, url: string, packageRoot: string) {
  await getExtensionManager().installDirectory(packageRoot)
  assert.equal(await ensureBrowserControlPlugin(), true)
  installBrowserWorkbenchHost(browser); installBrowserAccountWorkflow(() => accounts)
  installRuntimeLocaleGuardHostPorts(); installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
  const sessionId = 'synthetic-login-tool', turnId = 'synthetic-tool-turn', workspaceId = 'synthetic-login-workspace', workspace = path.join(directory, 'tool-workspace')
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true })
  const entries = [{ id: workspaceId, path: workspace, name: workspaceId, branch: '', sessionId }], dependencies = { loadWorkspaces: () => entries }
  const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies), release = installWorkspaceFilesystemAuthorityPort(authority)
  const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId, folderPath: workspace, accessMode: 'workspace-write', sessionId, actor: 'main-agent', persistence: 'runtime' })
  const selected = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspace], registeredWorkspaces: entries, platform: 'win32' })
  if (selected.status !== 'ready') throw new Error(selected.reasonCode)
  createSession({ id: sessionId, title: 'Synthetic sign-in task', createdAt: 1, updatedAt: 1 })
  const instance = captureHbsSessionSecurityInstanceSnapshot(sessionId)
  if (instance.status !== 'ready') throw new Error(instance.reasonCode)
  const permission = createHbsTurnPermissionState({ sessionId, turnId, sessionSecurityInstance: instance.snapshot, workspaceBinding: selected.binding, selection: { schemaVersion: 1, sessionId, profileId: ':workspace', revision: 1, source: 'session-metadata' }, platform: 'win32', sourceEnvironment: {} })
  if (permission.status !== 'ready') throw new Error(permission.reasonCode)
  const controller = new AbortController(), signal = controller.signal
  const binding = createHbsHarnessWorkspaceRuntimeToolBinding({ sessionId, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId), permissionState: permission.state, executionContext: context, workspacePath: workspace, capabilityEntries: [createBuiltinCapability('browser')], executableToolNames: ['browser'], recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }) })
  const snapshot: HarnessSessionSnapshot = { schemaVersion: 1, id: sessionId, revision: 1, createdAt: 1, updatedAt: 1, messages: [], turns: [{ id: turnId, status: 'running', startedAt: 1, inputMessageId: 'user', outputMessageIds: [], runtimeId: 'runtime' }], contextCheckpoints: [] }
  const tool = (await binding.resolveTools({ sessionId, turnId, session: snapshot, signal })).find(tool => tool.name === 'browser')!
  assert.ok(JSON.stringify(tool.inputSchema).includes('request_login'))
  const source = await browser.createSessionTab({ sessionId, workspaceId, url })
  const until = async (check: () => boolean) => { const end = Date.now() + 8000; while (!check()) { if (Date.now() > end) throw new Error('Fixture condition timed out'); await new Promise(resolve => setTimeout(resolve, 20)) } }
  try {
    const hint = await tool.execute({ sessionId, turnId, modelTurn: 1, callId: 'login-options', arguments: { action: 'login_options', tabId: source.id }, signal })
    assert.equal(hint.status, 'completed', JSON.stringify(hint)); assert.ok(JSON.stringify(hint).includes(accountId)); assert.ok(!JSON.stringify(hint).includes('SYNTHETIC_PASSWORD'))
    const pending = tool.execute({ sessionId, turnId, modelTurn: 2, callId: 'request-login', arguments: { action: 'request_login', tabId: source.id, accountId, purpose: 'Synthetic account task' }, signal })
    await until(() => accounts.state().logins.length === 1)
    const request = accounts.state().logins[0]; assert.equal(request.caller.sessionId, sessionId); assert.equal(request.caller.turnId, turnId)
    await accounts.approve(request.id, accountId, false)
    const target = accounts.state().logins[0].target!
    if (target.engine !== 'embedded') throw new Error('Wrong fixture engine')
    const blocked = await tool.execute({ sessionId, turnId, modelTurn: 3, callId: 'read-private', arguments: { action: 'snapshot', tabId: target.tabId }, signal })
    assert.equal(blocked.status, 'failed'); assert.ok(!JSON.stringify(blocked).includes('SYNTHETIC_PASSWORD'))
    await browser.open({ tabId: target.tabId, url: new URL('/business', url).href })
    await until(() => !browser.getState().tabs.find(tab => tab.id === target.tabId)?.loading)
    await accounts.finish(request.id)
    const result = await pending; assert.equal(result.status, 'completed', JSON.stringify(result)); assert.ok(JSON.stringify(result).includes('user-confirmed')); assert.ok(!JSON.stringify(result).includes('SYNTHETIC_PASSWORD'))
    browser.closeTab(target.tabId)
  } finally { controller.abort(); browser.closeTab(source.id); authority.releaseContext(context); release() }
}
