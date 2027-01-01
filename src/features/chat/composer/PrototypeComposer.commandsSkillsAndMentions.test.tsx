// SPDX-License-Identifier: MPL-2.0
import { deferred, skillAsset, useComposerHarness } from './test-support/composer-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ChatQueuedMessage, ChatTurnControlRequest, ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import { onExtensionAppPopoverRequest } from '@/features/extensions/extensionAppPopoverRequest'
import { useWorkbenchStore } from '@/store'
import { insertComposerReference } from './composerInsertion'

describe('PrototypeComposer — slash commands, skills, plugins, compact, and @ mentions', () => {
  const h = useComposerHarness()

  describe('slash navigation, localized commands, plugins, and @ workspace mentions', () => {
    it('does not erase the next edit when navigation finishes after the draft changes', async () => {
      let finish!: () => void
      h.mocks.command.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
      await h.render()
      await h.edit('/init')
      await h.key('Enter')
      expect(h.mocks.command).toHaveBeenCalledOnce()
      await h.edit('保住第二稿')
      await act(async () => { finish() })
      expect(h.input().value).toBe('保住第二稿')
    })

    it('never lets a restored short name trigger an identically named plugin', async () => {
      await h.renderPluginCommands([{ id: 'plan', label: '计划', action: { type: 'prompt-template', template: 'changed', submit: true } }])
      await act(async () => insertComposerReference({ kind: 'text', text: '/plan' }))
      await h.key('Enter')
      expect(h.input().value).toBe('/plan')
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.mocks.sendRich).not.toHaveBeenCalled()
      expect(h.mocks.command).not.toHaveBeenCalled()
      expect(h.container.querySelector('[role=option]')?.textContent).toContain('/helper:plan')
    })

    it('opens the declared popover from the default composer add menu with this column and the clicked anchor', async () => {
      const { plugin, publish } = await h.renderPluginCommands([], { draftScope: 'side', sessionId: h.sessionId })
      const receive = vi.fn()
      const release = onExtensionAppPopoverRequest(receive)
      try {
        await act(async () => publish({
          extensions: [{
            ...plugin,
            contributes: {
              ...plugin.contributes,
              actions: [{ id: 'quick-notes', label: 'Quick notes', placement: 'composer-menu', command: { type: 'open-popover', appId: 'notes', width: 320, height: 220 } }],
            },
          }],
        }))
        expect(h.container.querySelector('[aria-label="Quick notes"]')).toBeNull()
        await h.click('添加到这条消息')
        const button = document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Quick notes"]')!
        vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(28, 360, 180, 28))
        await act(async () => button.click())
        expect(receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          extensionId: plugin.id, appId: 'notes', sessionId: h.sessionId, draftScope: 'side', width: 320, height: 220, anchor: button,
          workspaceId: null, modelId: 'native::model-a',
          anchorRect: expect.objectContaining({ left: 28, top: 360, right: 208, bottom: 388 }),
        }))
        expect(button.isConnected).toBe(false)
        expect(h.mocks.send).not.toHaveBeenCalled()
      } finally {
        release()
      }
    })

    it('refreshes open skill shortcuts against the target session after scope changes and never falls back on a failed lookup', async () => {
      const snapshot = (id: string) => ({ roots: { profileRoot: 'F:/profile', workspaceRoot: null }, errors: [],
        assets: [skillAsset(id, ['chat.composer']), skillAsset('blocked', ['chat.composer'], false)] })
      let workspaceChanged!: () => void, skillChanged!: () => void, extensionsChanged!: () => void
      const stale = deferred<ReturnType<typeof snapshot>>()
      const read = vi.fn().mockResolvedValueOnce(snapshot('original'))
        .mockImplementationOnce(() => stale.promise)
        .mockResolvedValueOnce(snapshot('latest'))
        .mockRejectedValueOnce(new Error('Scope unavailable'))
      Object.assign(window.workbench, {
        listChatSkillManifests: read,
        onWorkspaceCollectionsChanged: (notify: () => void) => { workspaceChanged = notify; return () => {} },
        onSkillPresentationChanged: (notify: () => void) => { skillChanged = notify; return () => {} },
        onExtensionsChanged: (notify: () => void) => { extensionsChanged = notify; return () => {} },
      })
      await h.render()
      await h.edit('/')
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ sessionId: h.sessionId }))
      expect(h.container.textContent).toContain('/skill original')
      expect(h.container.textContent).not.toContain('/skill blocked')
      await act(async () => { workspaceChanged() })
      await act(async () => { skillChanged() })
      await act(async () => { stale.resolve(snapshot('obsolete')) })
      expect(h.container.textContent).toContain('/skill latest')
      expect(h.container.textContent).not.toContain('/skill obsolete')
      await act(async () => { extensionsChanged() })
      expect(h.container.textContent).not.toContain('/skill latest')
      expect(h.mocks.catalog).not.toHaveBeenCalled()
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it.each(['/explain', '/解释'])('expands %s to an editable request without sending or loading a writing skill', async command => {
      h.locale.translateKeys = true
      await h.render()
      await h.edit(command + ' 这段比喻\n第二行')
      await h.key('Enter')
      expect(h.input().value).toBe('请解释以下内容。\n这段比喻\n第二行')
      expect(h.container.querySelector('.hbs-leading-command')).toBeNull()
      expect(h.mocks.send).not.toHaveBeenCalled()
      await h.key('Enter')
      expect(h.mocks.send).toHaveBeenCalledWith(expect.objectContaining({ text: '请解释以下内容。\n这段比喻\n第二行' }))
    })

    it('converts a previous system Explain draft without taking over user skills of the same name', async () => {
      h.locale.translateKeys = true
      await h.render()
      await h.edit('/skill @system/explain 这段文字')
      await h.key('Enter')
      expect(h.input().value).toBe('请解释以下内容。\n这段文字')
      expect(h.mocks.send).not.toHaveBeenCalled()
      await h.edit('/skill @workspace/explain 这段文字')
      await h.key('Enter')
      expect(h.mocks.send).toHaveBeenCalledWith(expect.objectContaining({ text: '/skill @workspace/explain 这段文字' }))
    })

    it('executes source slash navigation and selects full-catalog skills without sending them', async () => {
      await h.render()
      await h.edit('/')
      expect(h.container.textContent).toContain('/files')
      expect(h.container.textContent).toContain('/skill mounted')
      expect(h.container.textContent).not.toContain('/skill unmounted')
      expect(h.container.textContent).not.toContain('/plan')
      await h.edit('/files')
      await h.click('发送')
      expect(h.mocks.command).toHaveBeenCalledWith('files')
      expect(h.mocks.send).not.toHaveBeenCalled()
      await h.edit('/skill unmounted')
      await h.key('Enter')
      expect(h.input().value).toBe('')
      expect(h.container.querySelector('.hbs-leading-command')?.getAttribute('title')).toBe('/skill @profile/unmounted')
      expect(h.mocks.send).not.toHaveBeenCalled()
      await h.key('Enter')
      expect(h.mocks.send).not.toHaveBeenCalled()
      await h.edit('Inspect')
      await h.key('Enter')
      expect(h.mocks.send).toHaveBeenCalledWith({ target: { kind: 'session', sessionId: h.sessionId }, text: '/skill @profile/unmounted Inspect' })
    })

    it.each(['main', 'side'] as const)('preserves retired commands in the %s draft without dispatch, send or enqueue', async draftScope => {
      h.locale.translateKeys = true
      const id = draftScope === 'side' ? 'side-chat' : h.sessionId
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true, snapshot: {
        version: 1, sessionId: id, revision: 0, queue: [], pausedReason: null, active: true, defaultMode: 'queue',
      } }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.renderPluginCommands([{ id: 'cache', aliases: ['缓存', '缓存维护'], label: 'Other',
        action: { type: 'prompt-template', template: 'unexpected', submit: true } }], { draftScope, sessionId: id })
      for (const text of ['/cache', '/cache status', '/cache stop', '／缓存 status', '/缓存维护', '  /ＣＡＣＨＥ stop', '/cache\nstop']) {
        await h.edit(text)
        await h.key('Enter')
        expect(h.input().value).toBe(text)
        expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toContain('此命令已停用')
      }
      await h.click('加入队列')
      expect(control.mock.calls.some(([req]) => req.type === 'enqueue')).toBe(false)
      expect(h.mocks.command).not.toHaveBeenCalled()
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.mocks.sendRich).not.toHaveBeenCalled()
    })

    it.each(['缓存维护', '示例 /cache stop', '/cache-like text'])('keeps ordinary text sendable: %s', async text => {
      await h.render()
      await h.edit(text)
      await h.key('Enter')
      expect(h.mocks.send).toHaveBeenCalledExactlyOnceWith({ target: { kind: 'session', sessionId: h.sessionId }, text })
    })

    it.each([false, true])('does not send a retired command from a qualified template with submit=%s', async submit => {
      await h.renderPluginCommands([{ id: 'cache', label: 'Other', action: { type: 'prompt-template', template: '/cache stop', submit } }])
      await h.edit('/helper:cache')
      await h.key('Enter')
      expect(h.input().value).toBe(submit ? '/helper:cache' : '/cache stop')
      await h.key('Enter')
      expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toBe('prototype.chat.retiredCommand')
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.mocks.sendRich).not.toHaveBeenCalled()
    })

    it('matches localized and standard commands, supports click/keyboard selection and refreshes with the locale', async () => {
      h.locale.translateKeys = true
      await h.render()
      await h.edit('/')
      const panel = () => h.container.querySelector('[data-screen-label="斜杠命令面板"]')!
      expect(panel().textContent).toContain('帮助')
      expect(panel().textContent).toContain('/help')
      await h.key('ArrowDown')
      await h.key('ArrowDown')
      await h.edit('/配')
      expect(panel().querySelector('[aria-selected="true"]')?.textContent).toContain('设置')
      await h.key('Enter')
      expect(h.mocks.command).toHaveBeenLastCalledWith('config')
      await h.edit('/FILES')
      await h.click('发送')
      expect(h.mocks.command).toHaveBeenLastCalledWith('files')
      await h.edit('/控制台')
      await act(async () => panel().querySelector<HTMLButtonElement>('button')!.click())
      expect(h.mocks.command).toHaveBeenLastCalledWith('terminal')
      await h.edit('/usage')
      expect(panel().textContent).toContain('用量与计费')
      h.locale.value = 'en-US'
      await h.render()
      expect(panel().textContent).toContain('Usage and billing')
      expect(panel().textContent).not.toContain('用量与计费')
      await h.edit('/usage and bill')
      await h.key('Enter')
      expect(h.mocks.command).toHaveBeenLastCalledWith('usage')
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('does not execute a command while an IME candidate is being confirmed', async () => {
      h.locale.translateKeys = true
      await h.render()
      await h.edit('/终端')
      await h.key('Enter', { isComposing: true })
      await h.key('Enter', { keyCode: 229 })
      expect(h.mocks.command).not.toHaveBeenCalled()
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.input().value).toBe('/终端')
      await h.key('Enter')
      expect(h.mocks.command).toHaveBeenCalledExactlyOnceWith('terminal')
    })

    it('shows the plugin, namespace and argument hint, then expands the selected command into the focused draft', async () => {
      await h.renderPluginCommands([{ id: 'review', label: 'Review files', argumentHint: '<path>', aliases: ['rv'], action: { type: 'prompt-template', template: 'Review $1: $ARGUMENTS' } }])
      await h.edit('/rv "two files"  later')
      const row = h.container.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')!
      expect(row.textContent).toContain('/helper:review <path>')
      expect(row.textContent).toContain('Editor tools')
      expect(row.querySelector('img')?.src).toContain('data:image/png;')
      await h.key('Enter', { isComposing: true })
      expect(h.input().value).toBe('/rv "two files"  later')
      await h.key('Enter')
      expect(h.input().value).toBe('Review two files: "two files"  later')
      await vi.waitFor(() => expect(document.activeElement).toBe(h.input()))
      expect(h.input().selectionStart).toBe(h.input().value.length)
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('queues the explicitly expanded multiline text and attachments, reusing the request after a lost acknowledgement', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 1, queue: [], active: true, pausedReason: null, defaultMode: 'queue' }
      let attempts = 0
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'enqueue' && ++attempts === 1) throw new Error('reply lost')
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.renderPluginCommands([{ id: 'go', label: 'Submit text', action: { type: 'prompt-template', template: '/goal $ARGUMENTS!', submit: true } }])
      const raw = '/helper:go \n  first\nsecond  '
      const expanded = '/goal \n  first\nsecond  !'
      const attachment = { type: 'file' as const, name: 'note.txt', content: 'aGk=' }
      await act(async () => insertComposerReference({ kind: 'attachment', attachment }))
      await h.edit(raw)
      expect(control.mock.calls.some(([req]) => req.type === 'enqueue')).toBe(false)
      await h.key('Enter')
      expect(h.input().value).toBe(raw)
      await h.key('Enter')
      const submissions = control.mock.calls.map(([request]) => request).filter((request) => request.type === 'enqueue')
      expect(submissions).toHaveLength(2)
      expect(submissions[0]).toMatchObject({ mode: 'queue', send: { content: expanded, userTurn: { displayContent: expanded, attachments: [attachment] } } })
      expect(submissions[1]).toEqual(submissions[0])
      expect(h.input().value).toBe('')
    })

    it('keeps colliding commands explicitly selectable and restores the short name when the other package is disabled', async () => {
      h.locale.translateKeys = true
      h.mocks.compact.mockResolvedValue({ status: 'compacted', sourceTokens: 600, replacementTokens: 300, savedTokens: 300 })
      const { plugin, publish } = await h.renderPluginCommands([
        { id: 'review', label: 'Review', action: { type: 'prompt-template', template: 'From helper' } },
        { id: 'compact', label: 'Compact', action: { type: 'prompt-template', template: 'Plugin compact' } },
      ])
      const other = { ...plugin, id: 'installed-other', packageId: 'other', name: 'Other' }
      await act(async () => publish({ extensions: [plugin, other] }))
      await h.edit('/review')
      await h.key('Enter')
      expect(h.input().value).toBe('/review')
      expect(h.container.querySelector('[role="option"][aria-selected="true"]')).toBeNull()
      await h.edit('/other:review')
      await h.key('Enter')
      expect(h.input().value).toBe('From helper')
      await h.edit('/compact')
      await h.key('Enter')
      await h.key('Enter')
      expect(h.mocks.compact).toHaveBeenCalledOnce()
      await act(async () => publish({ extensions: [plugin, { ...other, enabled: false }] }))
      await h.edit('/review')
      await h.key('Enter')
      expect(h.input().value).toBe('From helper')
    })

    it('routes plugin actions to their declared app, settings and dock while enforcing active-turn checks', async () => {
      const open = vi.fn()
      const { plugin } = await h.renderPluginCommands([
        { id: 'shrink', label: 'Shrink', action: { type: 'host-action', target: 'session.compact' } },
        { id: 'wipe', label: 'Clear', action: { type: 'host-action', target: 'session.clear' } },
        { id: 'prefs', label: 'Preferences', action: { type: 'host-action', target: 'workbench.open-settings' } },
        { id: 'dock', label: 'Dock', action: { type: 'host-action', target: 'workbench.toggle-dock' } },
        { id: 'notes', label: 'Notes', action: { type: 'open-app', appId: 'notes', presentation: 'popover' } },
        { id: 'page', label: 'Page', action: { type: 'open-app', appId: 'notes' } },
      ], { onOpenExtensionApp: open, generating: true })
      await h.edit('/shrink')
      await h.key('Enter')
      expect(h.mocks.compact).not.toHaveBeenCalled()
      expect(h.input().value).toBe('')
      expect(h.container.querySelector('.hbs-leading-command button')).toBeNull()
      h.input().setSelectionRange(0, 0)
      await h.key('Backspace')
      await h.edit('/wipe')
      await h.key('Enter')
      expect(h.mocks.command).not.toHaveBeenCalled()
      expect(h.input().value).toBe('/wipe')
      await h.edit('/prefs')
      await h.key('Enter')
      expect(h.mocks.command).toHaveBeenCalledExactlyOnceWith('config')
      const wasOpen = useWorkbenchStore.getState().workbenchPanel.open
      await h.edit('/dock')
      await h.key('Enter')
      expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(!wasOpen)
      const popover = vi.fn()
      const unsubscribe = onExtensionAppPopoverRequest(popover)
      try {
        await h.edit('/notes')
        await h.key('Enter')
        expect(popover).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ extensionId: plugin.id, appId: 'notes', anchor: h.input().closest('.hbs-composer') }))
        expect(open).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
      await h.edit('/page')
      await h.key('Enter')
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: plugin.id }), 'notes')
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('opens @ workspace file/folder autocomplete, keeps draft on Escape, and attaches selected workspace entry', async () => {
      const ws = { id: 'ws-1', name: 'HBS', path: 'F:/SampleProject', branch: 'main' }
      useWorkbenchStore.setState({ currentSessionId: null, workspaces: [ws], currentWorkspace: ws })
      const listWorkspaceDirectoryPage = vi.fn(async (_folderPath: string, relativePath = '') => (
        !relativePath
          ? { nodes: [{ name: 'src', path: 'src', isFolder: true }], nextCursor: null }
          : { nodes: [{ name: 'App.tsx', path: 'src/App.tsx', isFolder: false }], nextCursor: null }
      ))
      const captureChatFileAttachment = vi.fn().mockResolvedValue({
        type: 'file', name: 'App.tsx', mimeType: 'text/plain', content: 'Y29uc3QgYSA9IDE=',
        source: { kind: 'workspace', workspaceId: 'ws-1', workspaceName: 'HBS', workspacePath: 'F:/SampleProject', relativePath: 'src/App.tsx' },
      })
      Object.assign(window.workbench, { listWorkspaceDirectoryPage, captureChatFileAttachment })

      await h.render()
      await h.edit('请检查 @App')
      await vi.waitFor(() => {
        expect(listWorkspaceDirectoryPage).toHaveBeenCalled()
        expect(h.container.textContent).toContain('App.tsx')
      })

      await h.key('Escape')
      expect(h.input().value).toBe('请检查 @App')

      await h.edit('请检查 @App.tsx')
      await vi.waitFor(() => { expect(h.container.textContent).toContain('src/App.tsx') })
      await h.key('Enter')
      await vi.waitFor(() => {
        expect(captureChatFileAttachment).toHaveBeenCalledWith({ workspacePath: 'F:/SampleProject', relativePath: 'src/App.tsx' }, undefined, true)
      })
      expect(h.input().value).toBe('请检查 ')
    })
  })

  describe('goal, skill, and compact command execution and queueing', () => {
    it('creates a Goal through /goal without a budget and retries an uncertain reply with the same identity', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
      let attempts = 0
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'goal_create' && ++attempts === 1) throw new Error('reply lost')
        return { ok: true as const, snapshot: { ...snapshot, defaultMode: attempts ? 'steer' as const : 'queue' as const } }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.edit('normal instruction')
      await h.key('Enter')
      expect(control.mock.calls.some(([request]) => request.type === 'goal_create')).toBe(false)
      await h.edit('/goal Verify everything')
      expect(h.container.querySelector('.hbs-composer-turn-control')).toBeNull()
      expect(h.container.textContent).not.toContain('prototype.chat.goalDraftBudget')
      await h.key('Enter')
      expect(h.input().value).toBe('Verify everything')
      await h.key('Enter')
      const submissions = control.mock.calls.map(([request]) => request).filter((request) => request.type === 'goal_create')
      expect(submissions).toHaveLength(2)
      expect(submissions[0]).toEqual(submissions[1])
      expect(submissions[0]).toMatchObject({ send: { userTurn: { displayContent: 'Verify everything' } } })
      expect(submissions[0]).not.toHaveProperty('tokenBudget')
      expect(h.input().value).toBe('')
    })

    it('submits a Goal directly without a token limit', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.edit('/goal Finish this')
      expect(h.container.querySelector('.hbs-goal-draft-budget')).toBeNull()
      await h.key('Enter')
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'goal_create', send: expect.objectContaining({ content: 'Finish this' }) }))
      expect(control.mock.lastCall?.[0]).not.toHaveProperty('tokenBudget')
      expect(h.input().value).toBe('')
      expect(h.container.querySelector('[aria-label="停止生成"]')).toBeNull()
    })

    it.each(['/压', '/COM', '／ＣＯＭ'])('runs %s through the existing compaction action', async (command) => {
      h.locale.translateKeys = true
      h.mocks.compact.mockResolvedValue({ status: 'compacted', sourceTokens: 900, replacementTokens: 300, savedTokens: 600 })
      await h.render()
      await h.edit(command)
      expect(h.container.querySelector('[data-screen-label="斜杠命令面板"] [aria-selected="true"]')?.textContent).toContain('压缩')
      await h.key('Enter')
      expect(h.mocks.compact).not.toHaveBeenCalled()
      await h.key('Enter')
      expect(h.mocks.compact).toHaveBeenCalledExactlyOnceWith({ sessionId: h.sessionId, mode: 'commit' })
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('sends localized goal and skill arguments through their existing contracts without translating task text', async () => {
      h.locale.translateKeys = true
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.edit('/目标 目标')
      expect(h.container.querySelector('[data-screen-label="斜杠命令面板"]')).toBeNull()
      await h.key('Enter')
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'goal_create', send: expect.objectContaining({ content: '目标' }) }))
      await h.edit('／技能 "@profile/中文 Skill"\tKeep ＡＢＣ\n  /目标 is task text')
      await h.key('Enter')
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'enqueue', send: expect.objectContaining({ content: '/skill "@profile/中文 Skill" Keep ＡＢＣ\n  /目标 is task text' }) }))
      await h.edit('／技能　@profile/mounted　保留 Ａ')
      await h.key('Enter')
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'enqueue', send: expect.objectContaining({ content: '/skill @profile/mounted 保留 Ａ' }) }))
      await h.edit('请使用 /目标 完成正文')
      await h.key('Enter')
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'enqueue', send: expect.objectContaining({ content: '请使用 /目标 完成正文' }) }))
    })

    it('opens the full skill catalog with a localized prefix and preserves the task when replacing a skill', async () => {
      h.locale.translateKeys = true
      await h.render()
      await h.edit('/技能 unmounted')
      await h.key('Enter')
      expect(h.input().value).toBe('')
      expect(h.container.querySelector('.hbs-leading-command')?.getAttribute('title')).toBe('/skill @profile/unmounted')
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.container.querySelector('.hbs-leading-command button')).toBeNull()
      h.input().setSelectionRange(0, 0)
      await h.key('Backspace')
      await h.edit('/技能 "@profile/旧 Skill"\n  Keep task Ａ')
      await act(async () => insertComposerReference({ kind: 'skill', skillId: 'mounted', scope: 'profile' }))
      expect(h.input().value).toBe('  Keep task Ａ')
      expect(h.container.querySelector('.hbs-leading-command')?.getAttribute('title')).toBe('/skill @profile/mounted')
    })

    it('runs /compact once, clears the command at once and refuses a second run while Host is still compacting', async () => {
      const pending = deferred<{ status: 'compacted'; sourceTokens: number; replacementTokens: number; savedTokens: number }>()
      h.mocks.compact.mockReturnValue(pending.promise)
      await h.render()
      await h.edit('/compact')
      await h.key('Enter')
      expect(h.mocks.compact).not.toHaveBeenCalled()
      await h.key('Enter')
      expect(h.mocks.compact).toHaveBeenCalledExactlyOnceWith({ sessionId: h.sessionId, mode: 'commit' })
      expect(h.input().value).toBe('')
      await h.edit('/compact')
      await h.key('Enter')
      expect(h.mocks.compact).toHaveBeenCalledTimes(1)
      await h.key('Enter')
      expect(h.mocks.compact).toHaveBeenCalledTimes(1)
      await act(async () => { pending.resolve({ status: 'compacted', sourceTokens: 900, replacementTokens: 300, savedTokens: 600 }) })
      expect(useWorkbenchStore.getState().toasts.map((toast) => toast.message)).not.toContain('chatSlash.compactDone')
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('removes only the command at the start of the body and queues compact despite a steering preference', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: true, defaultMode: 'steer' }
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render({ generating: true })
      await h.edit('/compact preserve API')
      expect(h.input().value).toBe('preserve API')
      h.input().setSelectionRange(0, 0)
      await h.key('Backspace')
      expect(h.container.querySelector('.hbs-leading-command')).toBeNull()
      expect(h.input().value).toBe('preserve API')
      await h.edit('/compact preserve API')
      const pill = h.container.querySelector<HTMLElement>('.hbs-leading-command')
      expect(pill).not.toBeNull()
      expect(pill?.querySelector('button')).toBeNull()
      h.input().setSelectionRange(5, 5)
      h.input().blur()
      await act(async () => { pill!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(h.input())
      expect(h.input().selectionStart).toBe(0)
      expect(h.input().selectionEnd).toBe(0)
      await h.key('Backspace')
      expect(h.container.querySelector('.hbs-leading-command')).toBeNull()
      expect(h.input().value).toBe('preserve API')
      await h.edit('/compact preserve API')
      await h.key('Enter')
      expect(h.mocks.compact).not.toHaveBeenCalled()
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'enqueue', mode: 'queue',
        send: expect.objectContaining({ commandAction: 'compact', userTurn: expect.objectContaining({ displayContent: '/compact preserve API' }) }),
      }))
    })

    it('offers direct queue actions and restores the compact pill with its focus', async () => {
      const send = {
        sessionId: h.sessionId, requestId: 'shrink', commandAction: 'compact' as const, thinkingTier: 'off' as const,
        content: '/compact Keep API', backendType: 'native_agent' as const,
        userTurn: { version: 1 as const, messageId: 'intent', displayContent: '/compact Keep API' },
      }
      const row: ChatQueuedMessage = { id: 'shrink', mode: 'queue', status: 'queued', createdAt: 1, send }
      let snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [row], pausedReason: null, active: true, defaultMode: 'steer' }
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'begin_edit') snapshot = { ...snapshot, revision: 1, queue: [{ ...row, status: 'editing' }] }
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      const buttons = [...h.container.querySelectorAll<HTMLButtonElement>('.hbs-queue-row button')]
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual(['prototype.chat.compactAfterTurn', 'prototype.chat.editQueued', 'prototype.chat.queueCancel'])
      expect(buttons[0].disabled).toBe(true)
      await act(async () => buttons[1].click())
      expect(h.input().value).toBe('Keep API')
      expect(h.container.querySelector('.hbs-leading-command')?.getAttribute('title')).toBe('/compact')
      await h.edit('Updated')
      await h.key('Enter')
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'enqueue', editId: 'shrink', mode: 'queue', send: expect.objectContaining({ commandAction: 'compact', content: '/compact Updated' }) }))
      await h.click('prototype.chat.queueCancel')
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'cancel', itemId: 'shrink' }))
    })

    it('keeps cache commands in an edited queue item literal', async () => {
      const row: ChatQueuedMessage = { id: 'message', mode: 'queue', status: 'queued', createdAt: 1,
        send: { sessionId: h.sessionId, requestId: 'message', content: '/cache stop', backendType: 'native_agent', thinkingTier: 'off',
          userTurn: { version: 1, messageId: 'new-user', displayContent: '/cache stop' } } }
      let snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [row], pausedReason: 'user_paused', active: false, defaultMode: 'queue' }
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'begin_edit') snapshot = { ...snapshot, revision: 1, queue: [{ ...row, status: 'editing' }] }
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.click('prototype.chat.editQueued')
      await h.edit('/cache status')
      await h.key('Enter')
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ type: 'enqueue', editId: 'message', send: expect.objectContaining({ content: '/cache status' }) }))
    })

    it('keeps a returned replacement as literal text even when its content is a compact command', async () => {
      const row: ChatQueuedMessage = {
        id: 'replace', replaces: 'old-user', mode: 'queue', status: 'queued', createdAt: 1,
        send: { sessionId: h.sessionId, requestId: 'replace', content: '/compact', backendType: 'native_agent', thinkingTier: 'off', userTurn: { version: 1, messageId: 'new-user', displayContent: '/compact' } },
      }
      let snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [row], pausedReason: 'user_paused', active: false, defaultMode: 'steer' }
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'begin_edit') snapshot = { ...snapshot, revision: 1, queue: [{ ...row, status: 'editing' }] }
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.click('prototype.chat.editQueued')
      expect(h.input().value).toBe('/compact')
      expect(h.container.querySelector('.hbs-leading-command')).toBeNull()
      await h.key('Enter')
      const submission = control.mock.calls.map(([request]) => request).find((request) => request.type === 'enqueue')
      expect(submission).toMatchObject({ editId: 'replace', send: { userTurn: { displayContent: '/compact' } } })
      expect(submission?.send).not.toHaveProperty('commandAction')
      expect(h.mocks.compact).not.toHaveBeenCalled()
    })

    it('passes the optional focus from an idle compact pill to the host', async () => {
      h.mocks.compact.mockResolvedValue({ status: 'not_viable', sourceTokens: 0, replacementTokens: 0, savedTokens: 0 })
      await h.render()
      await h.edit('/compact   API contract  ')
      await h.key('Enter')
      expect(h.mocks.compact).toHaveBeenCalledExactlyOnceWith({ sessionId: h.sessionId, mode: 'commit', focusInstruction: 'API contract' })
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('supplies a recoverable queue draft when the visible session looks idle', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'steer' }
      Object.assign(window.workbench, { chatTurnControl: async () => ({ ok: true, snapshot }), onChatTurnControlChanged: () => () => {} })
      h.mocks.compact.mockResolvedValue({ status: 'queued' })
      await h.render()
      await h.edit('/compact Keep API')
      await h.key('Enter')
      expect(h.mocks.compact).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: h.sessionId, mode: 'commit', focusInstruction: 'Keep API',
        queueIfBusy: expect.objectContaining({
          type: 'enqueue', mode: 'queue', sessionId: h.sessionId,
          send: expect.objectContaining({ commandAction: 'compact', userTurn: expect.objectContaining({ messageId: expect.any(String), displayContent: '/compact Keep API' }) }),
        }),
      }))
      expect(h.input().value).toBe('')
      expect(h.mocks.send).not.toHaveBeenCalled()
    })
  })
})
