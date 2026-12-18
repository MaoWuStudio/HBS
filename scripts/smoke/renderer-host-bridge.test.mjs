// @vitest-environment jsdom
// SPDX-License-Identifier: MPL-2.0
// Cross-runtime consumer smoke suites: compose real Renderer owners with real
// Host SQLite persistence and real Electron permission preload bridges.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { act } from 'react'
import { jsx } from 'react/jsx-runtime'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyComposerDraftBody } from '@shared/chat/chatComposerDraft'
import { ChatComposerDraftStore, ensureChatComposerDraftSchema } from '../../electron/services/persistence/database/chat-composer-draft-store'
import {
  HBS_PERMISSION_CONFIRMATION_READ_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_READY_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL,
} from '../../shared/permissions/permissionConfirmation'

const permissionMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  exposed: [],
  roots: [],
  trackRoots: false,
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld(name, bridge) {
      // Use the real preload's chosen name so a mismatch with the page fails here.
      permissionMocks.exposed.push(name)
      Object.defineProperty(window, name, { configurable: true, value: bridge })
    },
  },
  ipcRenderer: { invoke: permissionMocks.invoke },
}))

vi.mock('react-dom/client', async (loadOriginal) => {
  const original = await loadOriginal()
  return {
    ...original,
    createRoot(...args) {
      const root = original.createRoot(...args)
      if (permissionMocks.trackRoots) permissionMocks.roots.push(root)
      return root
    },
  }
})

describe('composer draft persistence smoke', () => {
  const queued = (sessionId) => ({
    type: 'enqueue',
    sessionId,
    mode: 'queue',
    send: {
      sessionId,
      requestId: 'submitted-once',
      content: 'edit',
      backendType: 'native_agent',
      thinkingTier: 'high',
      userTurn: { version: 1, messageId: 'new-user', displayContent: 'edit' },
    },
  })
  const draft = (text) => ({ text, quotes: [], attachments: [], expandedQuotes: {} })
  let directory
  let databasePath
  let database
  let store
  let root
  let container
  let api
  let hook
  let flushRequest
  let cancelFlush
  let deleted
  let completed
  let invoke
  let session

  function Harness({ sessionId }) {
    api = hook('main', sessionId)
    return /* @__PURE__ */ jsx('textarea', {
      'aria-label': 'draft',
      value: api.state.draft.text,
      onChange: (event) => api.setDraft((current) => ({ ...current, text: event.currentTarget.value })),
    })
  }

  async function render(id) {
    await act(async () => root.render(/* @__PURE__ */ jsx(Harness, { sessionId: id })))
  }

  async function edit(text) {
    await act(async () => api.setDraft((current) => ({ ...current, text })))
  }

  async function flush() {
    const id = crypto.randomUUID()
    await act(async () => {
      flushRequest({ requestId: id })
      await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(expect.objectContaining({ requestId: id })))
    })
    const result = completed.mock.calls.find(([value]) => value.requestId === id)[0]
    await act(async () => cancelFlush())
    return result
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const parent = path.resolve('.tmp/test-artifacts')
    mkdirSync(parent, { recursive: true })
    directory = mkdtempSync(path.join(parent, 'composer-drafts-'))
    databasePath = path.join(directory, 'drafts.db')
    database = new Database(databasePath)
    database.exec('PRAGMA foreign_keys = ON; CREATE TABLE sessions (id TEXT PRIMARY KEY)')
    session = crypto.randomUUID()
    database.prepare('INSERT INTO sessions VALUES (?)').run(session)
    ensureChatComposerDraftSchema(database)
    store = new ChatComposerDraftStore(() => database)
    invoke = vi.fn(async (request) => store.request(request))
    completed = vi.fn()
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        composerDraft: invoke,
        onComposerDraftFlushRequest: (callback) => {
          flushRequest = callback
          return () => {}
        },
        onComposerDraftFlushCancelled: (callback) => {
          cancelFlush = callback
          return () => {}
        },
        onComposerDraftDeleted: (callback) => {
          deleted = callback
          return () => {}
        },
        completeComposerDraftFlush: completed,
      },
    })
    vi.resetModules()
    hook = (await import('../../src/features/chat/composer/composerDraftPersistence')).useComposerDraftPersistence
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    delete window.workbench
    database.close()
    rmSync(directory, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  it('keeps ordinary main drafts independent and does not resend attachment bytes while typing', async () => {
    const other = crypto.randomUUID()
    database.prepare('INSERT INTO sessions VALUES (?)').run(other)
    await render(session)
    await act(async () => api.setDraft({ ...draft('alpha'), attachments: [{ id: 'original-file', type: 'file', name: 'notes.txt', mimeType: 'text/plain', size: 3, content: 'YWJj' }] }))
    expect(await flush()).toMatchObject({ ok: true })
    await edit('alpha more')
    expect(await flush()).toMatchObject({ ok: true })
    const writes = invoke.mock.calls.map(([request]) => request).filter((request) => request.type === 'write')
    expect(writes.at(-1)).toMatchObject({ assets: [], document: { body: { text: 'alpha more' } } })
    await render(other)
    expect(api.state.draft.text).toBe('')
    await edit('beta')
    await flush()
    await render(session)
    expect(api.state.draft.text).toBe('alpha more')
    expect(api.state.draft.attachments[0]).toMatchObject({ id: 'original-file', content: 'YWJj' })
  })

  it('restores the confirmed revision after a new Renderer owner and a reopened SQLite connection', async () => {
    await render(session)
    await act(async () => api.setDraft({ ...draft('\u4E2D\u6587\u8349\u7A3F'), attachments: [{ id: 'image', name: '\u622A\u56FE.png', type: 'image', size: 3, content: 'YWJj', mimeType: 'image/png', preview: 'data:image/png;base64,YWJj' }] }))
    await flush()
    invoke.mockRejectedValue(new Error('host stopped'))
    await edit('unconfirmed tail')
    await act(async () => root.unmount())
    database.close()
    database = new Database(databasePath)
    store = new ChatComposerDraftStore(() => database)
    invoke.mockImplementation(async (request) => store.request(request))
    vi.resetModules()
    hook = (await import('../../src/features/chat/composer/composerDraftPersistence')).useComposerDraftPersistence
    root = createRoot(container)
    await render(session)
    expect(api.state.draft.text).toBe('\u4E2D\u6587\u8349\u7A3F')
    expect(api.state.draft.attachments[0]).toMatchObject({ content: 'YWJj', preview: 'data:image/png;base64,YWJj' })
  })

  it('saves healthy edits after partial recovery and retains the exact unreadable revision across restart', async () => {
    const key = { scope: 'main', sessionId: session }
    const good = { id: 'good', kind: 'attachment', json: JSON.stringify({ id: 'file', type: 'file', name: 'notes.txt', mimeType: 'text/plain', size: 3, content: 'YWJj' }) }
    const document = { version: 1, textRevision: 0, body: { ...draft('old text'), attachments: [good.id, 'missing', 'corrupt'] } }
    store.request({ type: 'write', key, expectedRevision: 0, mutationId: 'original', document, assets: [good, { ...good, id: 'missing' }, { ...good, id: 'corrupt' }] })
    database.pragma('foreign_keys = OFF')
    database.prepare("DELETE FROM chat_composer_draft_assets WHERE id = 'missing'").run()
    database.prepare("UPDATE chat_composer_draft_assets SET json = 'unreadable bytes' WHERE id = 'corrupt'").run()
    database.pragma('foreign_keys = ON')

    await render(session)
    expect(api.state.draft.attachments.map((item) => item.id)).toEqual(['file'])
    expect(api.state.recoveryError).toContain('composer_draft_asset_missing')
    await edit('healthy edit')
    invoke.mockImplementationOnce(async (request) => {
      store.request(request)
      throw new Error('reply lost')
    })
    expect(await flush()).toMatchObject({ ok: false, error: expect.stringContaining('reply lost') })
    expect(await flush()).toMatchObject({ ok: true })
    expect(api.state).toMatchObject({ error: null, recoveryError: null, retainedRecovery: true })
    await edit('newer edit')
    expect(await flush()).toMatchObject({ ok: true })
    await act(async () => root.unmount())
    database.close()
    database = new Database(databasePath)
    store = new ChatComposerDraftStore(() => database)
    vi.resetModules()
    hook = (await import('../../src/features/chat/composer/composerDraftPersistence')).useComposerDraftPersistence
    root = createRoot(container)
    await render(session)
    expect(api.state.draft).toMatchObject({ text: 'newer edit', attachments: [{ id: 'file', content: 'YWJj' }] })
    expect(api.state.error).toBeNull()
    expect(database.prepare('SELECT revision, document_json FROM chat_composer_draft_unrecovered_revisions').all()).toEqual([{ revision: 1, document_json: JSON.stringify(document) }])
    expect(database.prepare("SELECT json FROM chat_composer_draft_assets WHERE id = 'corrupt'").get()).toEqual({ json: 'unreadable bytes' })
  })

  it('keeps uncertain submission identity and both edit drafts through delayed hydration', async () => {
    const body = (text) => ({ ...emptyComposerDraftBody(), text })
    const request = queued(session)
    store.request({
      type: 'write',
      key: { scope: 'main', sessionId: session },
      expectedRevision: 0,
      mutationId: 'seed',
      assets: [{ id: 'request', kind: 'submission', json: JSON.stringify({ signature: 'same-request', request }) }],
      document: { version: 1, textRevision: 2, body: body('restored edit'), edit: { messageId: 'old-user', stash: body('ordinary stash') }, saved: body('another saved draft'), submission: { textRevision: 1, requestId: request.send.requestId, messageId: request.send.userTurn.messageId, requestAssetId: 'request', body: body('submitted edit'), editStash: body('ordinary stash') } },
    })
    let release
    invoke.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))
    await render(session)
    await edit('new insertion before restore')
    await act(async () => release(store.request({ type: 'read', key: { scope: 'main', sessionId: session } })))
    expect(api.state.draft.text).toBe('restored edit\n\nnew insertion before restore')
    expect(api.state.edit?.stash?.text).toBe('ordinary stash')
    expect(api.state.saved?.text).toBe('another saved draft')
    expect(api.current().submission?.request.send?.requestId).toBe('submitted-once')
    await flush()
    expect(invoke.mock.calls.every(([request2]) => ['read', 'write'].includes(request2.type))).toBe(true)
  })

  it('settles a late edit acknowledgement without overwriting new input or losing the ordinary stash', async () => {
    await render(session)
    await edit('edit')
    await act(async () => api.setEdit({ messageId: 'old-user', stash: draft('ordinary stash') }))
    const pending = { signature: 's', request: queued(session), body: api.state.draft, editStash: draft('ordinary stash'), textRevision: api.state.textRevision }
    await act(async () => api.prepareSubmission(pending))
    await edit('typed while awaiting admission')
    await act(async () => api.settleSubmission(pending))
    expect(api.state.draft.text).toBe('typed while awaiting admission')
    expect(api.state.edit).toBeNull()
    expect(api.rewind.hasSavedDraft).toBe(true)
    await act(async () => api.rewind.insertSavedDraft())
    expect(api.state.draft.text).toBe('typed while awaiting admission\n\nordinary stash')
  })

  it('atomically adopts a new session while retaining edits during the bind acknowledgement', async () => {
    await render(null)
    await edit('first prompt')
    await act(async () => api.beginBinding())
    const original = api
    await render(session)
    await edit('first prompt plus new typing')
    await act(async () => original.bind(session))
    expect(api.state.draft.text).toBe('first prompt plus new typing')
    await flush()
    expect(store.request({ type: 'read', key: { scope: 'main', sessionId: null } })).toMatchObject({ ok: true, record: { document: { body: { text: '' } } } })
    expect(store.request({ type: 'read', key: { scope: 'main', sessionId: session } })).toMatchObject({ ok: true, record: { document: { body: { text: 'first prompt plus new typing' } } } })
  })

  it('keeps input and reports flush failure, then accepts edits again when closing is cancelled', async () => {
    await render(session)
    await edit('do not lose this')
    invoke.mockRejectedValue(new Error('disk full'))
    expect(await flush()).toMatchObject({ ok: false, error: expect.stringContaining('disk full') })
    expect(api.state.draft.text).toBe('do not lose this')
    expect(api.closing).toBe(false)
    await edit('still editable')
    expect(api.state.draft.text).toBe('still editable')
    invoke.mockImplementation(async (request) => store.request(request))
    expect(await flush()).toMatchObject({ ok: true })
  })

  it('retains attachment-only edits made while a historical replacement awaits admission', async () => {
    await render(session)
    await edit('edit')
    const pending = { signature: 's', request: queued(session), body: api.state.draft, editStash: draft('ordinary stash'), textRevision: api.state.textRevision }
    await act(async () => api.prepareSubmission(pending))
    await act(async () => api.setDraft((current) => ({ ...current, attachments: [{ id: 'new-file', name: 'new.txt', type: 'file', mimeType: 'text/plain', content: 'YWJj', size: 3 }] })))
    await act(async () => api.settleSubmission(pending))
    expect(api.state.draft.attachments[0]?.id).toBe('new-file')
    expect(api.state.saved?.text).toBe('ordinary stash')
  })

  it('does not trap normal exit on a read-only unsupported draft, while preserving its disk bytes', async () => {
    const raw = '{"version":99,"valuable":"untouched"}'
    database.prepare('INSERT INTO chat_composer_drafts VALUES (?, ?, ?, ?, ?, ?, ?)').run(JSON.stringify(['main', session]), session, 'main', 1, 'old', raw, 1)
    await render(session)
    expect(api.state.error).toContain('composer_draft_storage_unsupported')
    expect(await flush()).toMatchObject({ ok: true })
    expect(database.prepare('SELECT document_json AS json FROM chat_composer_drafts').get()).toEqual({ json: raw })
    await edit('a real local change')
    expect(await flush()).toMatchObject({ ok: false })
    expect(api.state.draft.text).toBe('a real local change')
  })

  it('drops only explicitly permanently deleted session caches, so a rejected old autosave cannot block exit', async () => {
    await render(session)
    await edit('old session text')
    invoke.mockRejectedValue(new Error('composer_draft_session_missing'))
    expect(await flush()).toMatchObject({ ok: false })
    await act(async () => deleted({ sessionIds: [session] }))
    const writesBefore = invoke.mock.calls.length
    expect(await flush()).toMatchObject({ ok: true })
    expect(api.state.draft.text).toBe('')
    expect(invoke.mock.calls).toHaveLength(writesBefore)
  })

  it('waits for an already selected attachment before acknowledging a normal-close flush', async () => {
    await render(session)
    await edit('with file')
    let finish
    const reading = new Promise((resolve) => {
      finish = resolve
    })
    api.trackAttachmentRead(reading)
    await act(async () => flushRequest({ requestId: 'wait-file' }))
    expect(completed).not.toHaveBeenCalled()
    await act(async () => {
      api.addLoadedAttachment({ id: 'late-file', name: 'late.txt', type: 'file', mimeType: 'text/plain', content: 'YWJj', size: 3 })
      finish()
      await vi.waitFor(() => expect(completed).toHaveBeenCalledWith({ requestId: 'wait-file', ok: true }))
    })
    const recovered = store.request({ type: 'read', key: { scope: 'main', sessionId: session } })
    expect(recovered).toMatchObject({ ok: true, record: { document: { body: { text: 'with file', attachments: [expect.any(String)] } } } })
    await act(async () => cancelFlush())
  })

  it('retains the uncertain request after renderer restart and settles only its submitted references', async () => {
    await render(session)
    await act(async () => api.setDraft({
      ...draft('edit'),
      quotes: [{ id: 'q', sourceRole: 'assistant', text: 'quoted', createdAt: 1 }],
      attachments: [{ id: 'file', name: 'original.txt', type: 'file', mimeType: 'text/plain', content: 'YWJj', size: 3 }],
    }))
    const pending = { signature: 'same-request', request: queued(session), body: api.state.draft, textRevision: api.state.textRevision }
    await act(async () => api.prepareSubmission(pending))
    await edit('edit with later typing')
    await flush()
    await act(async () => root.unmount())
    vi.resetModules()
    hook = (await import('../../src/features/chat/composer/composerDraftPersistence')).useComposerDraftPersistence
    root = createRoot(container)
    await render(session)
    const restored = api.current().submission
    expect(restored.request.send?.requestId).toBe('submitted-once')
    await act(async () => api.settleSubmission(restored))
    expect(api.state.draft).toMatchObject({ text: 'edit with later typing', quotes: [], attachments: [] })
  })

  it.each([false, true])('retains A\u2192B\u2192A edit identity across a new Renderer owner (replacement=%s)', async (replacement) => {
    await render(session)
    await edit('A')
    const pending = {
      signature: 'same-request',
      request: queued(session),
      body: api.state.draft,
      textRevision: api.state.textRevision,
      ...(replacement ? { editStash: draft('ordinary stash') } : {}),
    }
    if (replacement) await act(async () => api.setEdit({ messageId: 'old', stash: draft('ordinary stash') }))
    await act(async () => api.prepareSubmission(pending))
    await edit('B')
    await edit('A')
    await flush()
    await act(async () => root.unmount())
    vi.resetModules()
    hook = (await import('../../src/features/chat/composer/composerDraftPersistence')).useComposerDraftPersistence
    root = createRoot(container)
    await render(session)
    const restored = api.current().submission
    expect(restored.textRevision).toBeLessThan(api.state.textRevision)
    await act(async () => api.settleSubmission(restored))
    expect(api.state.draft.text).toBe('A')
    if (replacement) expect(api.state.saved?.text).toBe('ordinary stash')
  })

  it('autosaves new target input after binding fails without waiting for another key or window close', async () => {
    await render(null)
    await edit('source draft')
    await flush()
    const original = api
    await act(async () => original.beginBinding())
    await render(session)
    await edit('typed while binding')
    invoke.mockImplementation(async (request) => {
      if (request.type === 'bind') throw new Error('binding transport failed')
      return store.request(request)
    })
    await act(async () => {
      await original.bind(session)
    })
    await act(async () => {
      await vi.waitFor(() => expect(store.request({ type: 'read', key: { scope: 'main', sessionId: session } })).toMatchObject({ ok: true, record: { document: { body: { text: 'typed while binding' } } } }))
    })
    expect(store.request({ type: 'read', key: { scope: 'main', sessionId: null } })).toMatchObject({ ok: true, record: { document: { body: { text: 'source draft' } } } })
  })

  it('keeps both local input and the existing target draft when a binding conflicts', async () => {
    store.request({ type: 'write', key: { scope: 'main', sessionId: session }, expectedRevision: 0, mutationId: 'occupied', assets: [], document: { version: 1, textRevision: 1, body: { ...emptyComposerDraftBody(), text: 'existing target draft' } } })
    await render(null)
    await edit('source draft')
    await flush()
    const original = api
    await act(async () => original.beginBinding())
    await render(session)
    await edit('local target edits')
    await act(async () => {
      await original.bind(session)
    })
    expect(api.state.error).toContain('composer_draft_bind_conflict')
    expect(api.state.draft.text).toBe('local target edits')
    expect(store.request({ type: 'read', key: { scope: 'main', sessionId: session } })).toMatchObject({ ok: true, record: { document: { body: { text: 'existing target draft' } } } })
    expect(store.request({ type: 'read', key: { scope: 'main', sessionId: null } })).toMatchObject({ ok: true, record: { document: { body: { text: 'source draft' } } } })
  })
})

describe('permission confirmation preload bridge', () => {
  beforeEach(() => {
    vi.resetModules()
    permissionMocks.invoke.mockReset()
    permissionMocks.trackRoots = true
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  })

  afterEach(async () => {
    await act(async () => {
      for (const root of permissionMocks.roots) root.unmount()
    })
    for (const name of permissionMocks.exposed) delete window[name]
    permissionMocks.roots.length = 0
    permissionMocks.exposed.length = 0
    permissionMocks.trackRoots = false
    document.getElementById('permission-confirmation-root')?.remove()
    delete document.documentElement.dataset.hbsTheme
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('connects the real permission preload to the confirmation page and returns the user decision', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    const container = document.createElement('div')
    container.id = 'permission-confirmation-root'
    document.body.append(container)
    const prompt = {
      requestId: 'full-access-request',
      tone: 'danger',
      title: '要开启完全访问权限吗？',
      message: '后续消息将在没有 Sandbox 的情况下运行。',
      detail: '仅在你信任任务内容时启用。',
      bullets: [],
      confirmLabel: '开启完全访问',
      cancelLabel: '取消',
      remember: { label: '以后不再确认', detail: '可在设置中撤销' },
      theme: 'dark',
    }
    permissionMocks.invoke.mockImplementation(async (channel) => (
      channel === HBS_PERMISSION_CONFIRMATION_READ_CHANNEL ? { ok: true, prompt } : undefined
    ))

    await import('../../electron/preload-permission-confirmation')
    await act(async () => { await import('../../src/authorization/permissionConfirmationEntry') })

    expect(container.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(prompt.title)
    expect(close).not.toHaveBeenCalled()
    expect(document.documentElement.dataset.hbsTheme).toBe('dark')
    expect(permissionMocks.invoke).toHaveBeenCalledWith(HBS_PERMISSION_CONFIRMATION_READY_CHANNEL, prompt.requestId)
    await act(async () => container.querySelector('input[type="checkbox"]').click())
    await act(async () => [...container.querySelectorAll('button')]
      .find((button) => button.textContent === prompt.confirmLabel).click())
    expect(permissionMocks.invoke.mock.calls.filter(([channel]) => channel === HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL))
      .toEqual([[HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL, {
        requestId: prompt.requestId, decision: 'confirm', rememberFullAccess: true,
      }]])
    expect(close).not.toHaveBeenCalled()
  })

  it('reports a prompt-read failure through the real preload rather than a user cancellation', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    const container = document.createElement('div')
    container.id = 'permission-confirmation-root'
    document.body.append(container)
    permissionMocks.invoke.mockImplementation(async (channel) => {
      if (channel === HBS_PERMISSION_CONFIRMATION_READ_CHANNEL) throw new Error('prompt unavailable')
    })
    await import('../../electron/preload-permission-confirmation')
    await act(async () => { await import('../../src/authorization/permissionConfirmationEntry') })
    expect(permissionMocks.invoke).toHaveBeenCalledWith(HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL)
    expect(permissionMocks.invoke.mock.calls.some(([channel]) => channel === HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL)).toBe(false)
    expect(close).not.toHaveBeenCalled()
  })
})
