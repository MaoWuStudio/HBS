// SPDX-License-Identifier: MPL-2.0
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fsSync from 'node:fs'
import fs, { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { BrowserWindow } from 'electron'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsBrowserPageTarget } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserLoginCaller } from '@shared/browser/browserAccountWorkflow'
import { BROWSER_PAGE_CONTENT_SCRIPT, type BrowserPageContentCommand } from '@shared/browser/browserPageContent'
import type { BrowserImportedCookieInput } from '@shared/browser/browserUserData'

const stateMocks = vi.hoisted(() => ({
  lockedPath: '',
  osAuthDirectory: '',
  powerMonitor: undefined as EventEmitter | undefined,
  realCopyFile: undefined as typeof copyFile | undefined,
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (text: string) => Buffer.from(Buffer.from(text).toString('base64'))),
    decryptStringAsync: vi.fn(async (bytes: Buffer) => ({
      result: Buffer.from(bytes.toString(), 'base64').toString(),
      shouldReEncrypt: true,
    })),
  },
}))

vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  stateMocks.realCopyFile = actual.copyFile
  const checkSharing = (file: unknown) => {
    if (stateMocks.lockedPath && file === stateMocks.lockedPath) throw Object.assign(new Error('Sharing violation'), { code: 'EBUSY' })
  }
  return {
    ...actual,
    copyFile: vi.fn(actual.copyFile),
    stat: async (...args: Parameters<typeof actual.stat>) => { checkSharing(args[0]); return actual.stat(...args) },
    lstat: async (...args: Parameters<typeof actual.lstat>) => { checkSharing(args[0]); return actual.lstat(...args) },
  }
})
vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => stateMocks.osAuthDirectory }))
vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  const { electronMock } = createElectronMock({
    safeStorage: stateMocks.safeStorage,
  })
  Object.defineProperty(electronMock, 'powerMonitor', {
    get: () => stateMocks.powerMonitor,
    configurable: true,
    enumerable: true,
  })
  return electronMock
})

import { BrowserAccountWorkflow } from './browser-account-workflow'
import { BrowserDataImporter } from './browser-data-importer'
import {
  BrowserExternalAuthHandoffService,
  detectExternalAuthBrowser,
  isAuthBrokerUrl,
  isOAuthBounceUrl,
  mapCdpCookiesForTarget,
  matchesExternalAuthTargetDomain,
  resolveExternalAuthHandoffUrls,
  resolveRegistrableSiteDomain,
} from './browser-external-auth-handoff'
import { BrowserHistory } from './browser-history'
import { BrowserOsAuth } from './browser-os-auth'
import { BrowserTranslationService } from './browser-translation-service'
import { BrowserUserDataStore } from './browser-user-data-store'
import { BrowserUserServices } from './browser-user-services'

describe('BrowserAccountWorkflow approval, private handback and save offers', () => {
  const directories: string[] = [], owners: BrowserAccountWorkflow[] = []
  afterEach(async () => {
    owners.splice(0).forEach(owner => owner.close())
    const parent = path.resolve('.tmp/test-artifacts')
    for (const directory of directories.splice(0)) {
      if (path.dirname(path.resolve(directory)) === parent && path.basename(directory).startsWith('browser-accounts-')) {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })

  const caller: BrowserLoginCaller = { sessionId: 'session', rootSessionId: 'session', turnId: 'turn', callId: 'call', workspaceId: 'workspace', actor: 'main-agent', label: 'Synthetic task' }
  async function fixture() {
    await fs.mkdir(path.resolve('.tmp/test-artifacts'), { recursive: true })
    const directory = await mkdtemp(path.resolve('.tmp/test-artifacts/browser-accounts-')); directories.push(directory)
    const data = new BrowserUserDataStore(path.join(directory, 'synthetic'), { available: () => true, encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString() }, () => {})
    const accountId = await data.saveAccount({ origin: 'https://example.test', site: 'Synthetic site', alias: 'Original alias', username: 'SYNTHETIC_USER', password: 'TEST_ONLY_PASSWORD' })
    const target: HbsBrowserPageTarget = { engine: 'embedded', tabId: 'source' }, privateTarget: HbsBrowserPageTarget = { engine: 'embedded', tabId: 'private' }
    let otp = false, privacy = true, sourceRevision = 1, closed = false
    const writes: BrowserPageContentCommand[] = []
    const createPrivate = vi.fn<() => Promise<HbsBrowserPageTarget>>(async () => privateTarget), handback = vi.fn(async () => {})
    const pages = {
      page: () => ({ url: 'https://example.test/login', documentRevision: sourceRevision, title: 'Synthetic login', sessionId: 'session' }),
      content: async (_target: HbsBrowserPageTarget, command: BrowserPageContentCommand, _revision?: number, assertCurrent?: () => void) => {
        assertCurrent?.()
        if (command.action === 'forms') return [{ id: 'form', kind: 'account', origin: 'https://example.test', destinationOrigin: 'https://example.test', label: 'Sign in', login: true, fields: ['username', 'password'] }]
        if (command.action === 'language') return 'en'
        if (command.action === 'privacy') return { populated: privacy, hasSensitiveForm: privacy || otp, hasPasswordOrCardForm: privacy }
        if (command.action === 'fill') { writes.push(command); return { filled: 2, fields: ['username', 'password'] } }
        if (command.action === 'submitLogin') { writes.push(command); return { submitted: true } }
        throw new Error('unexpected fixture operation')
      },
      protect: vi.fn(async () => {}),
      finish: async () => { if (privacy) throw new Error('Still private') },
      siteInfo: async () => ({ url: '', origin: null, title: '', security: 'unknown' as const }),
    }
    const services = new BrowserUserServices(data, new BrowserTranslationService(path.join(directory, 'translations')), pages, async () => { throw new Error('No Provider call in this fixture') })
    const owner = new BrowserAccountWorkflow(services, { page: pages.page, createPrivate, handback, hasPage: () => !closed }); owners.push(owner)
    return {
      setOtp: () => { otp = true; privacy = false }, data, owner, target, privateTarget, accountId, writes, createPrivate, handback, protect: pages.protect,
      setPrivacy: (value: boolean) => { privacy = value }, changeSource: () => { sourceRevision += 1 }, closePage: () => { closed = true },
      request: (signal?: AbortSignal) => owner.request({ target, caller, accountId, purpose: 'Read synthetic account page', assertCurrent: () => { signal?.throwIfAborted(); if (closed) throw new Error('browser_original_page_closed') }, signal }),
    }
  }

  it('binds human approval and private handback to one current caller without returning credentials', async () => {
    const f = await fixture(), result = f.request()
    await expect.poll(() => f.owner.state().logins.length).toBe(1)
    const prompt = f.owner.state().logins[0]
    expect(JSON.stringify(prompt)).not.toContain('TEST_ONLY_PASSWORD'); expect(f.createPrivate).not.toHaveBeenCalled()
    await f.owner.approve(prompt.id, f.accountId, true)
    expect(f.writes.map(command => command.action)).toEqual(['fill', 'submitLogin'])
    await expect(f.owner.finish(prompt.id)).rejects.toThrow('Still private')
    f.setPrivacy(false); await f.owner.finish(prompt.id)
    expect(await result).toMatchObject({ status: 'returned', authenticated: 'user-confirmed', target: f.privateTarget, submitted: true })
    expect(JSON.stringify(await result)).not.toContain('SYNTHETIC_USER'); expect(JSON.stringify(await result)).not.toContain('TEST_ONLY_PASSWORD')
    expect(f.handback).toHaveBeenCalledOnce()
  })

  it('automatically fills only an allowed actor, workspace and source under an unexpired user rule', async () => {
    const f = await fixture()
    await f.data.setAccountPolicy(f.accountId, { mode: 'auto', origins: ['https://example.test'], actors: ['main-agent'], workspaceIds: ['workspace'], expiresAt: new Date(Date.now() + 60_000).toISOString() })
    const result = f.request()
    await expect.poll(() => f.owner.state().logins[0]?.phase).toBe('private')
    f.setPrivacy(false); await f.owner.finish(f.owner.state().logins[0].id); expect(await result).toMatchObject({ status: 'returned' })
    await f.data.setAccountPolicy(f.accountId, { mode: 'auto', origins: ['https://example.test'], actors: ['agent-task'] })
    await expect(f.request()).rejects.toThrow('browser_login_policy_denied')
    await f.data.setAccountPolicy(f.accountId, { mode: 'auto', origins: ['https://example.test'], expiresAt: '2020-01-01T00:00:00Z' })
    await expect(f.request()).rejects.toThrow('browser_login_policy_denied')
  })

  it('rejects stale approval, cancellation and authorization changes before secret injection', async () => {
    const f = await fixture(), first = f.request()
    await expect.poll(() => f.owner.state().logins.length).toBe(1); const id = f.owner.state().logins[0].id
    f.changeSource(); await expect(f.owner.approve(id, f.accountId, true)).rejects.toThrow('browser_document_changed')
    f.owner.cancel(id); expect(await first).toMatchObject({ authenticated: false }); expect(f.writes).toHaveLength(0)
    const controller = new AbortController(), cancelled = f.request(controller.signal)
    await expect.poll(() => f.owner.state().logins.length).toBe(1); controller.abort(); expect(await cancelled).toMatchObject({ status: 'cancelled' })
    let release!: (target: HbsBrowserPageTarget) => void
    f.createPrivate.mockImplementation(() => new Promise(done => { release = done }))
    const revoked = f.request(); await expect.poll(() => f.owner.state().logins.length).toBe(1)
    const approval = f.owner.approve(f.owner.state().logins[0].id, f.accountId, true)
    await expect.poll(() => f.createPrivate.mock.calls.length).toBe(1)
    await f.data.setAccountPolicy(f.accountId, { mode: 'user-only', origins: [] }); release(f.privateTarget)
    await approval.catch(() => {}); expect(await revoked).toMatchObject({ status: 'revoked' }); expect(f.writes).toHaveLength(0)
  })

  it('offers one-page save/update only for changed submitted credentials and preserves aliases', async () => {
    const f = await fixture(); f.setPrivacy(false)
    const capture = { kind: 'account' as const, origin: 'https://example.test', title: 'New page title', values: { username: 'SYNTHETIC_USER', password: 'TEST_ONLY_PASSWORD' } }
    await f.owner.offer(f.target, capture); expect(f.owner.state().offers).toHaveLength(0)
    await f.owner.offer(f.target, { ...capture, values: { ...capture.values, password: 'CHANGED_TEST_ONLY' } })
    const offer = f.owner.state().offers[0]; expect(offer.update).toBe(true); expect(JSON.stringify(offer)).not.toContain('CHANGED_TEST_ONLY')
    expect(f.owner.readOffer(offer.id)).toMatchObject({ kind: 'account', input: { id: f.accountId, alias: 'Original alias', site: 'Synthetic site', password: 'CHANGED_TEST_ONLY' } })
    f.owner.dismissOffer(offer.id); expect(f.owner.state().offers).toHaveLength(0)
  })

  it('offers the submitted password as soon as the next page only asks for an OTP', async () => {
    const f = await fixture()
    await f.owner.offer(f.target, { kind: 'account', origin: 'https://example.test', title: 'Login', values: { username: 'test', password: 'synthetic' } })
    expect(f.owner.state().offers).toHaveLength(0)
    f.setOtp()
    await f.owner.reconcileOffers()
    expect(f.owner.state().offers).toHaveLength(1)
  })

  it('reprotects the private page when permission is revoked during handback', async () => {
    const f = await fixture(), result = f.request()
    await expect.poll(() => f.owner.state().logins.length).toBe(1)
    const id = f.owner.state().logins[0].id
    await f.owner.approve(id, f.accountId, false); f.setPrivacy(false)
    f.handback.mockImplementation(async () => { await f.data.setAccountPolicy(f.accountId, { mode: 'user-only', origins: [] }) })
    await expect(f.owner.finish(id)).rejects.toThrow('browser_login_policy_denied')
    expect(await result).toMatchObject({ status: 'revoked', authenticated: false })
    expect(f.protect).toHaveBeenCalledWith(f.privateTarget)
  })

  it('withdraws an approval still waiting on a changed inherited default rule', async () => {
    const f = await fixture(), result = f.request()
    await expect.poll(() => f.owner.state().logins.length).toBe(1)
    await f.data.setDefaultPolicy({ mode: 'user-only', origins: [] })
    expect(await result).toMatchObject({ status: 'revoked', authenticated: false })
    expect(f.owner.state().logins).toEqual([]); expect(f.writes).toEqual([])
  })

  it('creates immediate save offers for cards without cardholder names and for submitted addresses, rejecting lone email/phone captures', async () => {
    const f = await fixture()
    await f.owner.offer(f.target, { kind: 'card', origin: 'https://example.test', title: 'Checkout', values: { number: '4242 4242 4242 4242', expiry: '08/30', cvv: '888' } })
    const cardOffer = f.owner.state().offers.find(item => item.kind === 'card')!
    expect(cardOffer).toBeTruthy()
    expect(f.owner.readOffer(cardOffer.id)).toMatchObject({ kind: 'card', input: { holder: '', expiry: '08/30', number: '4242 4242 4242 4242' } })
    await f.owner.offer(f.target, { kind: 'address', origin: 'https://example.test', title: 'Shipping', values: { name: '张三', phone: '13800138000', city: '深圳市', line1: '科技园南区 1 号' } })
    const addrOffer = f.owner.state().offers.find(item => item.kind === 'address')!
    expect(f.owner.readOffer(addrOffer.id)).toMatchObject({ kind: 'address', input: { alias: '张三', name: '张三', city: '深圳市', line1: '科技园南区 1 号' } })

    const f2 = await fixture()
    await f2.owner.offer(f2.target, { kind: 'address', origin: 'https://accounts.google.com', title: '登录 - Google 账号', values: { phone: 'alice@gmail.com' } })
    await f2.owner.offer(f2.target, { kind: 'address', origin: 'https://example.test', title: 'Sign in', values: { phone: '13800138000' } })
    expect(f2.owner.state().offers).toHaveLength(0)
    await f2.owner.offer(f2.target, { kind: 'address', origin: 'https://example.test', title: 'Contact', values: { name: '李四', email: 'lisi@example.test' } })
    const contactOffer = f2.owner.state().offers.find(item => item.kind === 'address')!
    expect(f2.owner.readOffer(contactOffer.id)).toMatchObject({ kind: 'address', input: { alias: '李四', name: '李四', email: 'lisi@example.test', phone: '' } })
  })
})

describe('BrowserUserDataStore encrypted persistence and safeStorage', () => {
  const directories: string[] = []
  const protection = { available: () => true, encrypt: (text: string) => Buffer.from(Buffer.from(text).toString('base64')), decrypt: (bytes: Buffer) => Buffer.from(bytes.toString(), 'base64').toString() }
  async function fixture() {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-user-data-test-')); directories.push(directory)
    const filename = path.join(directory, 'data.enc')
    return { filename, store: new BrowserUserDataStore(filename, protection, () => {}) }
  }
  afterEach(async () => {
    for (const directory of directories.splice(0)) {
      if (!path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(directory).startsWith('hbs-user-data-test-')) throw new Error('unsafe test cleanup')
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('persists synthetic accounts and optional CVV while projections omit secret values', async () => {
    const { filename, store } = await fixture()
    const id = await store.saveAccount({ origin: 'https://example.test/login', site: 'Example', alias: 'Test', username: 'synthetic@example.test', password: 'SYNTHETIC_PASSWORD' })
    const card = await store.saveCard({ name: 'Synthetic', holder: 'TEST ONLY', number: '4111111111111111', expiry: '12/29', cvv: '123', saveCvv: true, billingAddressId: '' })
    const reopened = new BrowserUserDataStore(filename, protection, () => {}), snapshot = await reopened.list()
    expect(snapshot.accounts[0].origin).toBe('https://example.test')
    expect(JSON.stringify(snapshot)).not.toContain('SYNTHETIC_PASSWORD')
    expect(JSON.stringify(snapshot)).not.toContain('4111111111111111')
    expect(await reopened.readEntry('account', id)).toMatchObject({ password: 'SYNTHETIC_PASSWORD' })
    expect(await reopened.readEntry('card', card)).toMatchObject({ cvv: '123' })
    expect((await readFile(filename)).toString()).not.toContain('SYNTHETIC_PASSWORD')
    await reopened.saveCard({ id: card, name: 'Synthetic', holder: 'TEST ONLY', expiry: '12/29', saveCvv: false, billingAddressId: '' })
    expect(await reopened.readEntry('card', card)).toMatchObject({ cvv: '', saveCvv: false })
  })

  it('serializes concurrent saves and preserves records and unknown current-version fields', async () => {
    const { filename, store } = await fixture()
    await Promise.all(['one', 'two'].map(username => store.saveAccount({ origin: 'https://example.test', site: '', alias: '', username, password: 'synthetic' })))
    expect((await store.list()).accounts).toHaveLength(2)
    const raw = JSON.parse(protection.decrypt(await readFile(filename))); raw.future = { retained: true }; raw.accounts[0].futureAccount = 'keep'
    await writeFile(filename, protection.encrypt(JSON.stringify(raw)))
    await store.setDefaultPolicy({ mode: 'user-only', origins: [] })
    const saved = JSON.parse(protection.decrypt(await readFile(filename)))
    expect(saved.future).toEqual({ retained: true }); expect(saved.accounts).toHaveLength(2); expect(saved.accounts[0].futureAccount).toBe('keep')
  })

  it('retains unreadable data and never falls back to plaintext or includes secrets in parse errors', async () => {
    const { filename, store } = await fixture()
    await writeFile(filename, protection.encrypt('{"password":"SYNTHETIC_SECRET",INVALID'))
    const before = await readFile(filename)
    await expect(store.list()).rejects.toThrow('browser_saved_data_invalid')
    await expect(store.saveAccount({ origin: 'https://example.test', site: '', alias: '', username: 'test', password: 'new' })).rejects.toThrow('browser_saved_data_invalid')
    expect(await readFile(filename)).toEqual(before)
    const unavailable = new BrowserUserDataStore(filename, { ...protection, available: () => false }, () => {})
    await expect(unavailable.list()).rejects.toThrow('browser_saved_data_encryption_unavailable')
    expect(await readFile(filename)).toEqual(before)
  })

  it('clears an expiry when the user saves an unrestricted rule while retaining unknown fields', async () => {
    const { filename, store } = await fixture()
    const id = await store.saveAccount({ origin: 'https://example.test', site: '', alias: '', username: 'synthetic', password: 'TEST_ONLY' })
    const initial = { mode: 'auto', origins: [], expiresAt: '2027-01-01T00:00:00Z', futureRule: 'retain' }
    await store.setDefaultPolicy(initial); await store.setAccountPolicy(id, initial)
    await store.setDefaultPolicy({ mode: 'ask', origins: [] }); await store.setAccountPolicy(id, { mode: 'ask', origins: [] })
    const saved = await new BrowserUserDataStore(filename, protection, () => {}).list()
    expect(saved.defaultLoginPolicy).toMatchObject({ mode: 'ask', futureRule: 'retain' })
    expect(saved.defaultLoginPolicy.expiresAt).toBeUndefined()
    expect(saved.accounts[0].policy).toMatchObject({ mode: 'ask', futureRule: 'retain' })
    expect(saved.accounts[0].policy?.expiresAt).toBeUndefined()
  })

  it.each(['entry', 'collection'])('keeps accounts usable when the card %s is damaged and preserves the encrypted data', async kind => {
    const { filename, store } = await fixture()
    const account = { origin: 'https://example.test', site: '', alias: 'Original', username: 'synthetic', password: 'TEST_ONLY' }
    const accountId = await store.saveAccount(account)
    const card = { name: 'Synthetic', holder: 'TEST ONLY', number: '4111111111111111', expiry: '12/29', saveCvv: false, billingAddressId: '' }
    const cardId = await store.saveCard(card)
    const raw = JSON.parse(protection.decrypt(await readFile(filename)))
    const malformed = { ...raw.cards[0], expiry: { future: true } }
    raw.cards = kind === 'entry' ? [malformed] : { futureCollection: [malformed] }
    await writeFile(filename, protection.encrypt(JSON.stringify(raw)))
    const reopened = new BrowserUserDataStore(filename, protection, () => {})
    const listed = await reopened.list()
    expect(listed).toMatchObject({ accounts: [{ id: accountId, alias: 'Original' }], cards: [], unavailable: ['cards'] })
    expect(JSON.stringify(listed)).not.toContain('TEST_ONLY')
    expect(await reopened.readEntry('account', accountId)).toMatchObject({ password: 'TEST_ONLY' })
    await expect(reopened.readEntry('card', cardId)).rejects.toThrow('browser_saved_data_unavailable')
    await expect(reopened.saveCard({ ...card, id: cardId })).rejects.toThrow('browser_saved_data_unavailable')
    expect(await reopened.saveAccount({ ...account, alias: 'Renamed' })).toBe(accountId)
    const saved = JSON.parse(protection.decrypt(await readFile(filename)))
    expect(saved.cards).toEqual(raw.cards)
    expect(saved.accounts[0].alias).toBe('Renamed')
  })

  it('retains duplicate credentials and invalid rules without lending another account AI login authority', async () => {
    const { filename, store } = await fixture()
    const account = { origin: 'https://example.test', site: '', alias: '', password: 'TEST_ONLY' }
    const inherited = await store.saveAccount({ ...account, username: 'inherited' })
    const independent = await store.saveAccount({ ...account, username: 'independent', policy: { mode: 'auto', origins: [] } })
    const invalid = await store.saveAccount({ ...account, username: 'invalid' })
    const duplicate = await store.saveAccount({ ...account, username: 'duplicate' })
    const raw = JSON.parse(protection.decrypt(await readFile(filename)))
    raw.defaultLoginPolicy = { mode: 'future', origins: ['https://example.test'] }
    const rule = { mode: 'auto', origins: ['https://other.test/path'] }
    raw.accounts.find((row: { id: string }) => row.id === invalid).policy = rule
    raw.accounts.push({ ...raw.accounts.find((row: { id: string }) => row.id === duplicate), password: 'CONFLICT' })
    await writeFile(filename, protection.encrypt(JSON.stringify(raw)))
    const reopened = new BrowserUserDataStore(filename, protection, () => {})
    expect(await reopened.list()).toMatchObject({
      accounts: [{ id: inherited }, { id: independent, policy: { mode: 'auto' } }, { id: invalid, policy: { mode: 'user-only' } }],
      defaultLoginPolicy: { mode: 'user-only' },
      unavailable: ['accounts', 'defaultLoginPolicy'],
    })
    await expect(reopened.readEntry('account', duplicate)).rejects.toThrow('browser_saved_data_unavailable')
    await expect(reopened.remove('account', duplicate)).rejects.toThrow('browser_saved_data_unavailable')
    await expect(reopened.saveAccount({ ...account, username: 'duplicate' })).rejects.toThrow('browser_saved_data_unavailable')
    expect(await reopened.readEntry('account', invalid)).toMatchObject({ password: 'TEST_ONLY', policy: { mode: 'user-only' } })
    await reopened.saveAccount({ ...account, username: 'inherited', alias: 'Changed' })
    const saved = JSON.parse(protection.decrypt(await readFile(filename)))
    expect(saved.defaultLoginPolicy).toEqual(raw.defaultLoginPolicy)
    expect(saved.accounts.find((row: { id: string }) => row.id === invalid).policy).toEqual(rule)
    expect(saved.accounts.filter((row: { id: string }) => row.id === duplicate)).toEqual(raw.accounts.filter((row: { id: string }) => row.id === duplicate))
  })

  it('supports passwordless SMS website accounts and phone-only contact entries without requiring street line1', async () => {
    const { store } = await fixture()
    const smsAccountId = await store.saveAccount({ origin: 'https://sms.example.test', site: 'SMS Portal', alias: '', username: '13800138000' })
    const phoneContactId = await store.saveAddress({ alias: '', name: '王五', company: '', email: '', phone: '13800138000', country: '中国大陆', region: '', city: '', district: '', line1: '', line2: '', postal: '' })
    const listed = await store.list()
    expect(listed.accounts.find(a => a.id === smsAccountId)).toMatchObject({ origin: 'https://sms.example.test', alias: '13800138000', username: '13800138000' })
    expect(await store.readEntry('account', smsAccountId)).toMatchObject({ username: '13800138000', password: '' })
    expect(listed.addresses.find(a => a.id === phoneContactId)).toMatchObject({ alias: '王五', name: '王五', phone: '13800138000', line1: '' })
  })

  it('uses Electron async safeStorage APIs and unwraps DecryptStringAsyncReturnValue', async () => {
    stateMocks.safeStorage.isAsyncEncryptionAvailable.mockClear()
    stateMocks.safeStorage.encryptStringAsync.mockClear()
    stateMocks.safeStorage.decryptStringAsync.mockClear()
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-user-data-test-'))
    directories.push(directory)
    const filename = path.join(directory, 'default-protection.enc')
    const store = new BrowserUserDataStore(filename, undefined, () => {})
    const id = await store.saveAccount({ origin: 'https://async-safe-storage.example.test', site: 'Async Test', alias: '', username: 'async-user', password: 'ASYNC_SECRET_PASSWORD' })
    const reopened = new BrowserUserDataStore(filename, undefined, () => {})
    expect(await reopened.readEntry('account', id)).toMatchObject({ username: 'async-user', password: 'ASYNC_SECRET_PASSWORD' })
    expect(stateMocks.safeStorage.isAsyncEncryptionAvailable).toHaveBeenCalled()
    expect(stateMocks.safeStorage.encryptStringAsync).toHaveBeenCalledOnce()
    expect(stateMocks.safeStorage.decryptStringAsync).toHaveBeenCalledOnce()
  })
})

describe('BrowserUserServices autofill authority and translation routing', () => {
  const directories: string[] = []
  afterEach(async () => {
    for (const directory of directories.splice(0)) {
      if (path.dirname(path.resolve(directory)) === path.resolve(os.tmpdir()) && path.basename(directory).startsWith('hbs-browser-authority-')) {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })

  it('revalidates user-package authority after handoff and before any secret enters the page', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-browser-authority-')); directories.push(directory)
    const store = new BrowserUserDataStore(path.join(directory, 'data'), { available: () => true, encrypt: value => Buffer.from(value), decrypt: value => value.toString() }, () => {})
    const id = await store.saveAccount({ origin: 'https://example.test', site: '', alias: '', username: 'synthetic', password: 'TEST_ONLY' })
    let revoked = false
    const content = vi.fn(async (_target, command) => command.action === 'forms' ? [{ id: 'form', kind: 'account', origin: 'https://example.test', destinationOrigin: 'https://example.test', fields: ['username', 'password'], label: 'Login' }] : command.action === 'language' ? 'en' : { filled: 1, fields: ['password'] })
    const services = new BrowserUserServices(store, new BrowserTranslationService(path.join(directory, 'translations')), { page: () => ({ url: 'https://example.test', title: 'Test', documentRevision: 1 }), content, protect: async () => { revoked = true }, finish: async () => {}, siteInfo: async () => ({ url: 'https://example.test', origin: 'https://example.test', title: 'Test', security: 'unknown' }) }, async () => { throw new Error('no model use in this fixture') })
    await expect(services.fill({ engine: 'embedded', tabId: 'test' }, { documentRevision: 1, formId: 'form', reference: { kind: 'account', id } }, () => { if (revoked) throw new Error('package_authority_revoked') })).rejects.toThrow('package_authority_revoked')
    expect(content.mock.calls.some(([, command]) => command.action === 'fill')).toBe(false)
  })

  it('uses the stored model for manual translation even if an automatic origin is damaged', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-browser-authority-')); directories.push(directory)
    const filename = path.join(directory, 'translations')
    const settings = { language: 'French', instructions: '', provider: 'provider', model: 'selected-model', automaticOrigins: ['https://example.test', 'https://bad.example/path'], automaticLanguages: [] }
    await writeFile(filename, JSON.stringify({ schemaVersion: 1, settings, records: [] }))
    const store = new BrowserUserDataStore(path.join(directory, 'data'))
    const translations = new BrowserTranslationService(filename)
    const model = vi.fn(async () => ({ provider: 'provider', model: 'selected-model', async complete() { return [{ id: 'p', text: 'translated' }] } }))
    const openServices = (service: BrowserTranslationService) => new BrowserUserServices(store, service, {
      page: () => ({ url: 'https://example.test', title: 'Test', documentRevision: 1 }),
      content: async () => ({ version: 'v1', paragraphs: [{ id: 'p', text: 'Hello', sourceHash: 'sha' }] }),
      protect: async () => {}, finish: async () => {}, siteInfo: async () => ({ url: 'https://example.test', origin: 'https://example.test', title: 'Test', security: 'unknown' }),
    }, model)
    const services = openServices(translations)
    expect(await translations.state()).toMatchObject({ settings: { provider: 'provider', model: 'selected-model', automaticOrigins: ['https://example.test'] }, settingsIssue: expect.stringContaining('automaticOrigins') })
    const result = await services.translate({ engine: 'embedded', tabId: 'test' }, { language: 'Japanese', instructions: '' })
    expect(model).toHaveBeenCalledWith(expect.objectContaining({ provider: 'provider', model: 'selected-model' }))
    await expect.poll(async () => (await translations.state()).records.find(row => row.id === result.id)?.status).toBe('completed')
    expect(JSON.parse(await readFile(filename, 'utf8')).settings).toEqual(settings)
    await writeFile(filename, JSON.stringify({ schemaVersion: 1, settings: { ...settings, provider: 42 }, records: [] }))
    await expect(openServices(new BrowserTranslationService(filename)).translate({ engine: 'embedded', tabId: 'test' }, { language: 'Japanese', instructions: '' })).rejects.toThrow('provider')
    expect(model).toHaveBeenCalledOnce()
  })

  it('applies matched cached paragraphs when minor page text changes and surfaces same-site related accounts safely', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-browser-authority-')); directories.push(directory)
    const store = new BrowserUserDataStore(path.join(directory, 'data'), { available: () => true, encrypt: value => Buffer.from(value), decrypt: value => value.toString() }, () => {})
    const relatedId = await store.saveAccount({ origin: 'https://auth.example.com', site: 'Example Auth', alias: 'SSO Account', username: 'alice@example.com', password: 'SECRET_PASSWORD' })
    const translations = new BrowserTranslationService(path.join(directory, 'translations.json'))
    let pageParagraphs = [{ id: 'p1', text: 'Architecture overview', sourceHash: 'h1' }, { id: 'p2', text: 'Updated 2 hours ago', sourceHash: 'h2' }]
    let appliedCommand: unknown = null, filledValues: unknown = null
    const services = new BrowserUserServices(store, translations, {
      page: () => ({ url: 'https://app.example.com/docs', title: 'Docs', documentRevision: 3 }),
      content: async (_target, command) => {
        if (command.action === 'text') return { version: 'v-now', language: 'en', paragraphs: pageParagraphs }
        if (command.action === 'apply') { appliedCommand = command; return { version: 'v-now', applied: command.paragraphs.length, total: pageParagraphs.length } }
        if (command.action === 'forms') return [{ id: 'f1', kind: 'account', origin: 'https://app.example.com', destinationOrigin: 'https://app.example.com', fields: ['username', 'password'], label: 'Sign in' }]
        if (command.action === 'language') return 'en'
        if (command.action === 'fill') { filledValues = command.values; return { filled: 2, fields: ['username', 'password'] } }
        return null
      },
      protect: async () => {}, finish: async () => {},
      siteInfo: async () => ({ url: 'https://app.example.com/docs', origin: 'https://app.example.com', title: 'Docs', security: 'secure' }),
    }, async () => ({ provider: 'fixture', model: 'synthetic', async complete(input) { return input.paragraphs.map(p => ({ id: p.id, text: `中文:${p.text}` })) } }))

    const record = await services.translate({ engine: 'embedded', tabId: 'test' }, { language: '简体中文', instructions: '' })
    await expect.poll(async () => (await translations.state()).records.find(r => r.id === record.id)?.status).toBe('completed')
    pageParagraphs = [{ id: 'p1-new', text: 'Architecture overview', sourceHash: 'h1' }, { id: 'p2-new', text: 'Updated 3 hours ago', sourceHash: 'h2-updated' }]
    expect(await services.show({ engine: 'embedded', tabId: 'test' }, record.id)).toEqual({ applied: 1, total: 2, unmatched: 1 })
    expect(appliedCommand).toMatchObject({ action: 'apply', partial: true, paragraphs: [{ id: 'p1-new', text: '中文:Architecture overview', source: 'Architecture overview' }] })

    const suggestions = await services.suggestions({ engine: 'embedded', tabId: 'test' })
    expect(suggestions.accounts).toHaveLength(0)
    expect(suggestions.relatedAccounts?.map(a => a.id)).toEqual([relatedId])
    await expect(services.fill({ engine: 'embedded', tabId: 'test' }, { documentRevision: 3, formId: 'f1', reference: { kind: 'account', id: relatedId } })).rejects.toThrow('browser_autofill_origin_changed')
    expect((await services.fill({ engine: 'embedded', tabId: 'test' }, { documentRevision: 3, formId: 'f1', reference: { kind: 'account', id: relatedId }, allowRelatedOrigin: true })).filled).toBe(2)
    expect(filledValues).toEqual({ username: 'alice@example.com', password: 'SECRET_PASSWORD' })
  })

  it('routes default translation to local NMT, never silently falls back to paid AI on missing packs, and honors one-off engineOverride', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-browser-authority-')); directories.push(directory)
    const store = new BrowserUserDataStore(path.join(directory, 'data'))
    const translations = new BrowserTranslationService(path.join(directory, 'translations.json'))
    const aiModelFactory = vi.fn(async () => ({ provider: 'openai', model: 'gpt-6-luna', async complete(input: { paragraphs: { id: string; text: string }[] }) { return input.paragraphs.map(p => ({ id: p.id, text: `AI:${p.text}` })) } }))
    const localModelFactory = vi.fn(async (snapshot: { language: string }) => {
      if (snapshot.language === 'ja') throw new Error('browser_translation_language_pack_missing:ja:日语:inbound')
      return { provider: 'local-nmt', model: 'bergamot-base', async complete(input: { paragraphs: { id: string; text: string }[] }) { return input.paragraphs.map(p => ({ id: p.id, text: `NMT:${p.text}` })) } }
    })
    let currentLang = 'ja'
    const services = new BrowserUserServices(store, translations, {
      page: () => ({ url: 'https://example.jp/article', title: 'Article', documentRevision: 1 }),
      content: async () => ({ version: 'v1', language: currentLang, paragraphs: [{ id: 'p1', text: 'こんにちは', sourceHash: 'h1' }] }),
      protect: async () => {}, finish: async () => {},
      siteInfo: async () => ({ url: 'https://example.jp/article', origin: 'https://example.jp', title: 'Article', security: 'secure' }),
    }, aiModelFactory, localModelFactory)

    await expect(services.translate({ engine: 'embedded', tabId: 'tab-1' }, { language: '简体中文' })).rejects.toThrow('browser_translation_language_pack_missing:ja:日语:inbound')
    expect(aiModelFactory).not.toHaveBeenCalled()
    expect((await translations.state()).records).toHaveLength(0)

    const oneOffAi = await services.translate({ engine: 'embedded', tabId: 'tab-1' }, { language: '简体中文', engineOverride: 'ai-model' })
    expect(aiModelFactory).toHaveBeenCalledOnce()
    expect((await translations.state()).settings.engine).toBe('local-nmt')
    await expect.poll(async () => (await translations.state()).records.find(r => r.id === oneOffAi.id)?.status).toBe('completed')

    currentLang = 'en'
    const localRun = await services.translate({ engine: 'embedded', tabId: 'tab-1' }, { language: '简体中文' })
    await expect.poll(async () => (await translations.state()).records.find(r => r.id === localRun.id)?.status).toBe('completed')
    expect(aiModelFactory).toHaveBeenCalledOnce()
  })

  it('appends observed SPA content to the active bilingual record and restores the appended node with the original page', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-browser-authority-')); directories.push(directory)
    const dom = new JSDOM('<html lang="en"><main><p>First paragraph</p></main></html>', { url: 'https://example.test', runScripts: 'outside-only' })
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 300, 30)
    const translations = new BrowserTranslationService(path.join(directory, 'history'))
    const input = { engine: 'embedded' as const, tabId: 'test' }
    const services = new BrowserUserServices(new BrowserUserDataStore(path.join(directory, 'data')), translations, {
      page: () => ({ url: dom.window.location.href, title: 'SPA', documentRevision: 7 }),
      content: async (_target, command) => dom.window.eval(BROWSER_PAGE_CONTENT_SCRIPT + '(' + JSON.stringify(command) + ')'),
      finish: async () => {}, protect: async () => {}, siteInfo: async () => { throw new Error('unused') },
    }, async () => ({ provider: 'fixture', model: 'offline-test', async complete({ paragraphs }) { return paragraphs.map(p => ({ id: p.id, text: '译 ' + p.text })) } }))
    try {
      await translations.settings({ ...(await translations.state()).settings, engine: 'ai-model', displayMode: 'bilingual' })
      const row = await services.translate(input, {})
      await expect.poll(async () => (await translations.getSummary(row.id))?.status).toBe('completed')
      await services.show(input, row.id)
      const watching = services.watchTranslation(input, row.id, 7, () => {})
      const extra = dom.window.document.createElement('p'); extra.textContent = 'Loaded after scroll'
      dom.window.document.querySelector('main')!.append(extra)
      expect(await watching).toBe(true)
      await expect.poll(async () => (await translations.getSummary(row.id))?.completed).toBe(2)
      const record = (await translations.getRecord(row.id))!
      expect(record.paragraphs.map(p => p.source)).toEqual(['First paragraph', 'Loaded after scroll'])
      expect(await services.applyDelta(input, row.id, 7, [record.paragraphs[1].id], () => {})).toMatchObject({ applied: 1 })
      expect(extra.querySelector('[data-hbs-bilingual-block]')?.textContent).toBe('译 Loaded after scroll')
      await services.show(input, null)
      expect(extra.textContent).toBe('Loaded after scroll')
      expect(dom.window.document.querySelector('[data-hbs-bilingual-block]')).toBeNull()
      expect(await services.applyDelta(input, row.id, 7, [record.paragraphs[1].id], () => {})).toBeNull()
    } finally { await translations.stop(); dom.window.close() }
  })

  it('preloads only the installed local route on opening the translation panel', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-browser-authority-')); directories.push(directory)
    const translations = new BrowserTranslationService(path.join(directory, 'history'))
    const preload = vi.fn(async () => {}), complete = vi.fn(async () => []), ai = vi.fn(async () => ({ provider: 'host', model: 'model', complete }))
    const local = vi.fn(() => ({ provider: 'local-nmt', model: 'bergamot', preload, complete }))
    const services = new BrowserUserServices(new BrowserUserDataStore(path.join(directory, 'data')), translations, {
      page: () => ({ url: 'https://example.test', title: 'Page', documentRevision: 1 }),
      content: vi.fn(), finish: vi.fn(), protect: vi.fn(), siteInfo: vi.fn(),
    }, ai, local)
    const target = { engine: 'embedded' as const, tabId: 'tab' }
    await services.prepareTranslation(target, 'en')
    expect(preload).toHaveBeenCalledOnce()
    expect(complete).not.toHaveBeenCalled()
    expect((await translations.state()).records).toEqual([])
    await translations.settings({ ...(await translations.state()).settings, engine: 'ai-model' })
    await services.prepareTranslation(target, 'en')
    expect(preload).toHaveBeenCalledOnce()
    expect(ai).not.toHaveBeenCalled()
  })
})

describe('BrowserOsAuth verification caching and Windows Hello helper', () => {
  it('shares verification, expires after five minutes and invalidates pending verification on lock', async () => {
    stateMocks.powerMonitor = new EventEmitter()
    const verify = vi.fn().mockResolvedValue('Verified')
    const auth = new BrowserOsAuth(() => ({} as BrowserWindow), verify)
    vi.useFakeTimers()
    try {
      await Promise.all([auth.verify(), auth.verify()]); await auth.verify()
      expect(verify).toHaveBeenCalledTimes(1)
      verify.mockResolvedValueOnce('Canceled')
      await expect(auth.verify({ fresh: true })).rejects.toThrow('browser_os_auth_canceled')
      await auth.verify()
      vi.advanceTimersByTime(300001); await auth.verify()
      expect(verify).toHaveBeenCalledTimes(4)
      stateMocks.powerMonitor.emit('suspend')
      const pending = auth.verify()
      stateMocks.powerMonitor.emit('lock-screen')
      await expect(pending).rejects.toThrow('browser_os_auth_failed')
      verify.mockResolvedValueOnce('Canceled')
      await expect(auth.verify()).rejects.toThrow('browser_os_auth_canceled')
      for (const status of ['DeviceNotPresent', 'NotConfiguredForUser']) {
        verify.mockResolvedValueOnce(status)
        await expect(auth.verify()).resolves.toBeUndefined()
      }
      verify.mockResolvedValueOnce('DisabledByPolicy')
      await expect(auth.verify()).rejects.toThrow('browser_os_auth_failed')
    } finally { auth.close(); vi.useRealTimers() }
  })

  it.runIf(process.platform === 'win32')('checks Windows Hello availability without prompting, reuses the GUI binary and rejects tampering', async () => {
    stateMocks.powerMonitor = new EventEmitter()
    const parent = path.resolve('.tmp/test-artifacts')
    fsSync.mkdirSync(parent, { recursive: true })
    // The helper repeats its SHA-256 in both the directory and the executable name.
    stateMocks.osAuthDirectory = fsSync.mkdtempSync(parent + path.sep)
    const focus = vi.fn()
    const auth = new BrowserOsAuth(() => ({ getNativeWindowHandle: () => Buffer.alloc(8), isDestroyed: () => false, focus } as unknown as BrowserWindow))
    try {
      const available = await auth.configured()
      const directory = path.join(stateMocks.osAuthDirectory, 'security/os-auth')
      const [name] = fsSync.readdirSync(directory)
      expect(name).toMatch(/^hbs-os-consent-[a-f0-9]{64}$/)
      const file = path.join(directory, name, name + '.exe')
      const bytes = fsSync.readFileSync(file)
      expect(bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 24 + 68)).toBe(2)
      const before = fsSync.statSync(file)
      expect(await auth.configured()).toBe(available)
      expect(fsSync.statSync(file).mtimeMs).toBe(before.mtimeMs)
      fsSync.appendFileSync(file, 'changed')
      await expect(auth.configured()).rejects.toThrow('browser_os_auth_failed')
      expect(focus).not.toHaveBeenCalled()
    } finally {
      auth.close()
      if (path.dirname(stateMocks.osAuthDirectory) === parent) fsSync.rmSync(stateMocks.osAuthDirectory, { recursive: true, force: true })
    }
  })
})

describe('BrowserDataImporter profile discovery, decryption and contention', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let root: string, vendor: string, profile: string, csv: string, scratch: string, importer: BrowserDataImporter, history: BrowserHistory, data: BrowserUserDataStore

  function encryptV10(plaintext: Buffer, masterKey: Buffer): Buffer {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', masterKey, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return Buffer.concat([Buffer.from('v10', 'ascii'), iv, encrypted, cipher.getAuthTag()])
  }

  beforeEach(async () => {
    stateMocks.lockedPath = ''
    if (stateMocks.realCopyFile) vi.mocked(copyFile).mockImplementation(stateMocks.realCopyFile)
    await fs.mkdir(parent, { recursive: true })
    root = await fs.mkdtemp(path.join(parent, 'profile-import-'))
    vendor = path.join(root, 'Google/Chrome/User Data')
    profile = path.join(vendor, 'Profile 1')
    csv = path.join(root, 'export.csv')
    scratch = path.join(root, 'scratch')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(vendor, 'Local State'), JSON.stringify({
      profile: { info_cache: { 'Profile 1': { name: '工作' }, '../escape': {}, missing: {} } },
      os_crypt: { app_bound_encrypted_key: 'fixture' },
    }))
    const db = new Database(path.join(profile, 'History'))
    db.exec("CREATE TABLE urls(id INTEGER, url TEXT, title TEXT); CREATE TABLE visits(url INTEGER, visit_time INTEGER); INSERT INTO urls VALUES(1,'https://example.test/?token=secret','Site'); INSERT INTO visits VALUES(1,13360000000000000)")
    db.close()
    data = new BrowserUserDataStore(path.join(root, 'test-vault'), { available: () => true, encrypt: x => Buffer.from(x), decrypt: x => x.toString() }, () => {})
    history = new BrowserHistory(path.join(root, 'history.json'))
    importer = new BrowserDataImporter(root, scratch, data, rows => history.merge(rows), async () => csv)
  })

  afterEach(async () => {
    stateMocks.lockedPath = ''
    if (stateMocks.realCopyFile) vi.mocked(copyFile).mockImplementation(stateMocks.realCopyFile)
    if (path.dirname(root) === parent) await fs.rm(root, { recursive: true, force: true })
  })

  it('discovers valid profiles, merges exported credentials and visits, and removes private database copies', async () => {
    expect(await importer.listImportSources()).toEqual([{ id: 'chrome:Profile 1', browser: 'chrome', name: '工作', history: true, requiresElevationForAppBound: true }])
    const id = await data.saveAccount({ origin: 'https://example.test', site: 'My site', alias: 'Personal', username: 'one', password: 'previous', policy: { mode: 'user-only', origins: [] } })
    await fs.writeFile(csv, '\uFEFFname,url,username,password\r\nSite,https://example.test/login,one,"two,\n""three"""\r\nBad,javascript:void(0),invalid,ignored\r\n')
    const input = { sourceId: 'chrome:Profile 1', passwords: false, history: true }
    const fallback = { sourceId: 'csv', passwords: true, history: false }
    const before = await fs.readFile(path.join(profile, 'History'))
    expect(await importer.importBrowserData(fallback)).toMatchObject({ passwords: 1, history: 0, skipped: 1, issues: [] })
    expect(await importer.importBrowserData(input)).toMatchObject({ passwords: 0, history: 1, skipped: 0, issues: [] })
    expect(await data.readEntry('account', id)).toMatchObject({ alias: 'Personal', site: 'My site', password: 'two,\n"three"', policy: { mode: 'user-only' } })
    expect(history.list()[0].url).not.toContain('secret')
    expect(await importer.importBrowserData(fallback)).toMatchObject({ passwords: 0, skipped: 2 })
    expect(await importer.importBrowserData(input)).toMatchObject({ history: 0, skipped: 1 })
    expect(await fs.readFile(path.join(profile, 'History'))).toEqual(before)
    expect(await fs.readdir(scratch)).toEqual([])
  })

  it('reports source contention and keeps unrelated imports available', async () => {
    vi.mocked(copyFile).mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    await fs.writeFile(csv, 'url,username,password\nhttps://example.test,fixture,synthetic')
    expect(await importer.importBrowserData({ sourceId: 'chrome:Profile 1', passwords: false, history: true })).toMatchObject({ passwords: 0, history: 0, issues: ['browser_source_locked'] })
    expect(await importer.importBrowserData({ sourceId: 'csv', passwords: true, history: false })).toMatchObject({ passwords: 1, issues: [] })
    await expect(importer.importBrowserData({ sourceId: '../other', passwords: false, history: true })).rejects.toThrow('browser_import_source_missing')
    expect(await fs.readdir(scratch)).toEqual([])
  })

  it('keeps a locked Edge profile selectable alongside Chrome and retries it after release', async () => {
    const edge = path.join(root, 'Microsoft/Edge/User Data')
    const edgeHistory = path.join(edge, 'Default', 'History')
    await fs.mkdir(path.dirname(edgeHistory), { recursive: true })
    await fs.writeFile(path.join(edge, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: '默认' } } } }))
    await fs.copyFile(path.join(profile, 'History'), edgeHistory)
    const edgeId = 'edge:Default', chromeId = 'chrome:Profile 1'
    stateMocks.lockedPath = edgeHistory
    try {
      expect(await importer.listImportSources()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: edgeId, name: '默认' }), expect.objectContaining({ id: chromeId, name: '工作' }),
      ]))
      expect((await importer.inspectImportSource(edgeId)).history.status).toBe('locked')
      expect((await importer.inspectImportSource(chromeId)).history.status).toBe('ready')
      expect(await importer.importBrowserData({ sourceId: edgeId, passwords: false, history: true })).toMatchObject({ history: 0, issues: ['browser_source_locked'] })
    } finally { stateMocks.lockedPath = '' }
    expect((await importer.inspectImportSource(edgeId)).history).toEqual({ status: 'ready', records: 1 })
    expect(await importer.importBrowserData({ sourceId: edgeId, passwords: false, history: true })).toMatchObject({ history: 1, issues: [] })
  })

  it('reports a checkpoint during the history snapshot as retryable and imports the committed visits on retry', async () => {
    const file = path.join(profile, 'History'), writer = new Database(file)
    const copy = vi.mocked(copyFile)
    try {
      writer.pragma('journal_mode = WAL')
      writer.prepare('INSERT INTO visits VALUES (?, ?)').run(1, 13360000000001000n)
      copy.mockImplementation(async (from, to) => {
        if (from === file + '-wal' && writer.open) writer.close()
        await stateMocks.realCopyFile!(from, to)
      })
      const input = { sourceId: 'chrome:Profile 1', passwords: false, history: true }
      expect(await importer.importBrowserData(input)).toMatchObject({ issues: ['browser_source_locked'], history: 0 })
      expect(await fs.readdir(scratch)).toEqual([])
      expect(await importer.importBrowserData(input)).toMatchObject({ issues: [], history: 2 })
    } finally {
      if (stateMocks.realCopyFile) copy.mockImplementation(stateMocks.realCopyFile)
      if (writer.open) writer.close()
    }
  })

  it('marks a history store missing a required column as unreadable during inspection', async () => {
    const db = new Database(path.join(profile, 'History'))
    try { db.exec('ALTER TABLE urls DROP COLUMN title') } finally { db.close() }
    expect((await importer.inspectImportSource('chrome:Profile 1')).history).toEqual({ status: 'unreadable', records: 0 })
  })

  it('decrypts v10 passwords and v24/v20 cookies directly, counts v20 rows, strips SHA256 host prefixes, and zeroes master key buffers', async () => {
    const rawMasterKey = randomBytes(32)
    const encryptedKeyPayload = Buffer.concat([Buffer.from('DPAPI', 'ascii'), Buffer.from('wrapped-key-fixture', 'utf8')]).toString('base64')
    await fs.writeFile(path.join(vendor, 'Local State'), JSON.stringify({
      profile: { info_cache: { 'Profile 1': { name: '工作' } } },
      os_crypt: { encrypted_key: encryptedKeyPayload, app_bound_encrypted_key: 'fixture' },
    }))
    await fs.mkdir(path.join(profile, 'Network'), { recursive: true })
    const existingId = await data.saveAccount({ origin: 'https://passport.bilibili.com', site: '哔哩哔哩', alias: '大号', username: 'alice', password: 'old-password', policy: { mode: 'user-only', origins: [] } })

    const passwordsDb = new Database(path.join(profile, 'Login Data'))
    const cookiesDb = new Database(path.join(profile, 'Network/Cookies'))
    try {
      passwordsDb.exec('CREATE TABLE logins(origin_url TEXT, action_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)')
      const insertLogin = passwordsDb.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      insertLogin.run('https://passport.bilibili.com/login', '', 'alice', encryptV10(Buffer.from('new-bili-pass', 'utf8'), rawMasterKey), 0)
      insertLogin.run('https://github.com/login', '', 'octocat', encryptV10(Buffer.from('gh-secret-123', 'utf8'), rawMasterKey), 0)
      insertLogin.run('https://ignored.example/', '', '', Buffer.alloc(0), 1)
      insertLogin.run('https://google.com/', '', 'user1', Buffer.from('v20-protected-1'), 0)
      insertLogin.run('https://google.com/', '', 'user2', Buffer.from('v20-protected-2'), 0)

      cookiesDb.pragma('journal_mode = WAL')
      cookiesDb.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('version', '24');
        CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, has_expires INTEGER, top_frame_site_key TEXT);`)
      const futureExpires = (BigInt(Math.floor(Date.now() / 1000) + 86400) + 11644473600n) * 1000000n
      const pastExpires = (BigInt(Math.floor(Date.now() / 1000) - 3600) + 11644473600n) * 1000000n
      const v24Cookie = (hostKey: string, val: string) =>
        encryptV10(Buffer.concat([createHash('sha256').update(hostKey, 'utf8').digest(), Buffer.from(val, 'utf8')]), rawMasterKey)

      const insertCookie = cookiesDb.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      insertCookie.run('.bilibili.com', 'SESSDATA', '', v24Cookie('.bilibili.com', 'sess-val-123'), '/', futureExpires, 1, 1, 0, 1, '')
      insertCookie.run('account.bilibili.com', 'sid', '', v24Cookie('account.bilibili.com', 'host-only-val'), '/auth', 0n, 1, 0, 1, 0, '')
      insertCookie.run('github.com', '__Host-user_session', '', v24Cookie('github.com', 'gh-session'), '/', futureExpires, 1, 1, 2, 1, '')
      insertCookie.run('.bilibili.com', 'OLD_TOKEN', '', v24Cookie('.bilibili.com', 'expired'), '/', pastExpires, 1, 1, 1, 1, '')
      insertCookie.run('.tracker.example', 'cid', '', v24Cookie('.tracker.example', 'part'), '/', futureExpires, 1, 1, 0, 1, 'https://other.example')
      insertCookie.run('.google.com', 'SID', '', Buffer.from('v20-cookie-blob'), '/', futureExpires, 1, 1, 0, 1, '')

      const returnedKeyBuffers: Buffer[] = []
      const unwrapSpy = vi.fn(async (payload: Buffer) => {
        expect(payload.toString('utf8')).toBe('wrapped-key-fixture')
        const copy = Buffer.from(rawMasterKey); returnedKeyBuffers.push(copy); return copy
      })
      const savedCookies: BrowserImportedCookieInput[] = []
      const saveCookiesSpy = vi.fn(async (rows: readonly BrowserImportedCookieInput[]) => { savedCookies.push(...rows); return { imported: rows.length, skipped: 0 } })
      const pickCsvSpy = vi.fn()
      const directImporter = new BrowserDataImporter(root, scratch, data, rows => history.merge(rows), pickCsvSpy, saveCookiesSpy, unwrapSpy)

      expect(await directImporter.inspectImportSource('chrome:Profile 1')).toEqual({
        passwords: { status: 'ready', importable: 2, appBound: 2 },
        cookies: { status: 'ready', importable: 3, appBound: 1 },
        history: { status: 'ready', records: 1 },
      })
      expect(unwrapSpy).toHaveBeenCalledTimes(1)
      expect(returnedKeyBuffers[0]?.every(byte => byte === 0)).toBe(true)

      expect(await directImporter.importBrowserData({ sourceId: 'chrome:Profile 1', passwords: true, cookies: true, history: true })).toEqual({
        passwords: 2, cookies: 3, history: 1, skipped: 1, appBoundSkipped: { passwords: 2, cookies: 1 }, issues: [],
      })
      expect(pickCsvSpy).not.toHaveBeenCalled()
      expect(unwrapSpy).toHaveBeenCalledTimes(2)
      expect(returnedKeyBuffers[1]?.every(byte => byte === 0)).toBe(true)

      expect(await data.readEntry('account', existingId)).toMatchObject({ origin: 'https://passport.bilibili.com', site: '哔哩哔哩', alias: '大号', username: 'alice', password: 'new-bili-pass', policy: { mode: 'user-only', origins: [] } })
      const gh = (await data.list()).accounts.find(a => a.origin === 'https://github.com')!
      expect(await data.readEntry('account', gh.id)).toMatchObject({ origin: 'https://github.com', username: 'octocat', password: 'gh-secret-123' })
      expect(savedCookies).toEqual([
        expect.objectContaining({ hostKey: '.bilibili.com', name: 'SESSDATA', value: 'sess-val-123', path: '/', secure: true, httpOnly: true, sameSite: 0 }),
        expect.objectContaining({ hostKey: 'account.bilibili.com', name: 'sid', value: 'host-only-val', path: '/auth', secure: true, httpOnly: false, sameSite: 1 }),
        expect.objectContaining({ hostKey: 'github.com', name: '__Host-user_session', value: 'gh-session', path: '/', secure: true, httpOnly: true, sameSite: 2 }),
      ])
      expect(savedCookies[1]?.expiresAt).toBeUndefined()

      cookiesDb.exec("UPDATE meta SET value = '20' WHERE key = 'version'; DELETE FROM cookies;")
      const longV20PlainValue = 'legacy-v20-cookie-value-longer-than-32-bytes-ok'
      insertCookie.run('legacy.example', 'token', '', encryptV10(Buffer.from(longV20PlainValue, 'utf8'), rawMasterKey), '/', futureExpires, 1, 1, 1, 1, '')
      savedCookies.length = 0
      expect(await directImporter.importBrowserData({ sourceId: 'chrome:Profile 1', passwords: false, cookies: true, history: false })).toMatchObject({ cookies: 1, issues: [] })
      expect(savedCookies).toEqual([expect.objectContaining({ hostKey: 'legacy.example', name: 'token', value: longV20PlainValue })])
      expect(await fs.readdir(scratch)).toEqual([])
    } finally { cookiesDb.close(); passwordsDb.close() }
  })

  it('distinguishes missing stores, damaged databases, locked stores and unavailable DPAPI keys', async () => {
    expect(await importer.inspectImportSource('chrome:Profile 1')).toMatchObject({ passwords: { status: 'missing', importable: 0, appBound: 0 }, cookies: { status: 'missing', importable: 0, appBound: 0 } })
    await fs.writeFile(path.join(profile, 'Login Data'), 'invalid database')
    expect(await importer.inspectImportSource('chrome:Profile 1')).toMatchObject({ passwords: { status: 'unreadable' }, cookies: { status: 'missing' } })
    await fs.unlink(path.join(profile, 'History'))
    expect((await importer.inspectImportSource('chrome:Profile 1')).history).toEqual({ status: 'missing', records: 0 })
    expect(await importer.importBrowserData({ sourceId: 'chrome:Profile 1', history: true, passwords: true })).toMatchObject({
      appBoundSkipped: { passwords: 'browser_source_unreadable' },
      issues: ['browser_passwords_import_failed', 'browser_history_import_failed'],
    })
    await expect(importer.inspectImportSource('chrome:../outside')).rejects.toThrow('browser_import_source_missing')
    expect(await fs.readdir(scratch)).toEqual([])
  })

  it('projects only public source fields and aggregate inspection counts', async () => {
    const { inspectBrowserImportSources } = await import('./browser-import-summary')
    const source = { ...(await importer.listImportSources())[0]!, path: profile, credentials: 'fixture-password' }
    const passwords = { status: 'locked' as const, importable: 0, appBound: 4, path: profile }, cookies = { status: 'ready' as const, importable: 2, appBound: 3, value: 'fixture-cookie' }
    const inspector = { listImportSources: async () => [source], inspectImportSource: vi.fn(async () => ({ passwords, cookies, history: { status: 'ready' as const, records: 1, path: profile } })) }
    const result = await inspectBrowserImportSources({ sourceId: source.id }, inspector)
    expect(result.inspection).toEqual({ passwords: { status: 'locked', importable: 0, appBound: 4 }, cookies: { status: 'ready', importable: 2, appBound: 3 }, history: { status: 'ready', records: 1 } })
    expect(JSON.stringify(result)).not.toMatch(/fixture-cookie|fixture-password|"path"/u)
    await expect(inspectBrowserImportSources({ sourceId: profile }, inspector)).rejects.toThrow('source_missing')
    expect(inspector.inspectImportSource).toHaveBeenCalledTimes(1)
  })
})

describe('BrowserExternalAuthHandoffService and domain/cookie helpers', () => {
  let tempRoot = ''
  beforeEach(() => { tempRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'hbs-ext-auth-test-')) })
  afterEach(() => { fsSync.rmSync(tempRoot, { recursive: true, force: true }) })

  it('resolves registrable domains and filters cookies strictly to the target site or Google/Apple property', () => {
    expect(resolveRegistrableSiteDomain('github.com')).toBe('github.com')
    expect(resolveRegistrableSiteDomain('api.github.com')).toBe('github.com')
    expect(resolveRegistrableSiteDomain('app.example.co.uk')).toBe('example.co.uk')
    expect(resolveRegistrableSiteDomain('alice.github.io')).toBe('alice.github.io')
    expect(matchesExternalAuthTargetDomain('.github.com', 'github.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('github.com', 'github.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('api.github.com', 'github.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('.google.com', 'github.com')).toBe(false)
    expect(matchesExternalAuthTargetDomain('accounts.google.com', 'github.com')).toBe(false)
    expect(matchesExternalAuthTargetDomain('appleid.apple.com', 'github.com')).toBe(false)
    expect(matchesExternalAuthTargetDomain('evilgithub.com', 'github.com')).toBe(false)
    expect(matchesExternalAuthTargetDomain('bob.github.io', 'alice.github.io')).toBe(false)
    expect(matchesExternalAuthTargetDomain('.github.io', 'alice.github.io')).toBe(false)
    expect(matchesExternalAuthTargetDomain('alice.github.io', 'alice.github.io')).toBe(true)

    // Google and Apple properties sync their own account session cookies without leaking unrelated sites.
    expect(matchesExternalAuthTargetDomain('.google.com', 'accounts.google.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('accounts.google.com', 'accounts.google.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('accounts.google.com', 'mail.google.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('.google.com', 'gmail.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('.youtube.com', 'www.youtube.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('accounts.google.com', 'www.youtube.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('.github.com', 'accounts.google.com')).toBe(false)
    expect(matchesExternalAuthTargetDomain('appleid.apple.com', 'www.youtube.com')).toBe(false)
    expect(matchesExternalAuthTargetDomain('appleid.apple.com', 'appleid.apple.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('.icloud.com', 'appleid.apple.com')).toBe(true)
    expect(matchesExternalAuthTargetDomain('.google.com', 'appleid.apple.com')).toBe(false)
  })

  it('recognizes OAuth bounce and cross-domain auth broker URLs without misclassifying standard login pages', () => {
    expect(isOAuthBounceUrl('https://github.com/sessions/social/google/initiate')).toBe(true)
    expect(isOAuthBounceUrl('https://app.example/api/auth/signin/google')).toBe(true)
    expect(isOAuthBounceUrl('https://gitlab.com/users/auth/google_oauth2')).toBe(true)
    expect(isOAuthBounceUrl('https://xyz.supabase.co/auth/v1/authorize?provider=google')).toBe(true)
    expect(isOAuthBounceUrl('https://demo.firebaseapp.com/__/auth/handler?apiKey=1')).toBe(true)
    expect(isOAuthBounceUrl('https://tenant.auth0.com/authorize?client_id=abc&connection=google-oauth2')).toBe(true)
    expect(isOAuthBounceUrl('https://notion.so/api/v3/loginWithGoogle')).toBe(true)
    expect(isOAuthBounceUrl('https://github.com/login')).toBe(false)
    expect(isOAuthBounceUrl('https://chatgpt.com/auth/login')).toBe(false)

    expect(isAuthBrokerUrl('https://auth.openai.com/log-in')).toBe(true)
    expect(isAuthBrokerUrl('https://tenant.us.auth0.com/u/login?state=opaque')).toBe(true)
    expect(isAuthBrokerUrl('https://id.atlassian.com/login')).toBe(true)
    expect(isAuthBrokerUrl('https://chatgpt.com/')).toBe(false)
  })

  it('resolves launch and post-sync return URLs safely across third-party sites, Google services, and direct Google sign-in', () => {
    expect(resolveExternalAuthHandoffUrls({ currentUrl: 'https://accounts.google.com/v3/signin/identifier?client_id=1', authReferrerUrl: 'https://github.com/login?return_to=https%3A%2F%2Fgithub.com%2Forg%2Frepo' })).toEqual({
      launchUrl: 'https://github.com/login?return_to=https%3A%2F%2Fgithub.com%2Forg%2Frepo', returnUrl: 'https://github.com/org/repo', targetHost: 'github.com',
    })
    expect(resolveExternalAuthHandoffUrls({ currentUrl: 'https://accounts.google.com/v3/signin/identifier', authReferrerUrl: 'https://github.com/sessions/social/google/initiate?return_to=%2Fsettings' })).toEqual({
      launchUrl: 'https://github.com/settings', returnUrl: 'https://github.com/settings', targetHost: 'github.com',
    })
    expect(resolveExternalAuthHandoffUrls({ currentUrl: 'https://accounts.google.com/v3/signin/identifier', authReferrerUrl: 'https://github.com/login' })).toEqual({
      launchUrl: 'https://github.com/login', returnUrl: 'https://github.com/', targetHost: 'github.com',
    })
    // Direct Google sign-in without referrer launches clean Google sign-in and returns to Google Account.
    expect(resolveExternalAuthHandoffUrls({ currentUrl: 'https://accounts.google.com/v3/signin/identifier?dsh=S-stale', authReferrerUrl: null })).toEqual({
      launchUrl: 'https://accounts.google.com/', returnUrl: 'https://myaccount.google.com/', targetHost: 'accounts.google.com',
    })
    // Direct Google sign-in carrying a continue target resolves the target Google service cleanly.
    expect(resolveExternalAuthHandoffUrls({ currentUrl: 'https://accounts.google.com/v3/signin/identifier?dsh=S-stale&continue=https%3A%2F%2Fmail.google.com%2Fmail%2F', authReferrerUrl: null })).toEqual({
      launchUrl: 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmail.google.com%2Fmail%2F',
      returnUrl: 'https://mail.google.com/mail/',
      targetHost: 'mail.google.com',
    })
    // Nested OAuth continue -> redirect_uri recovers the relying-party origin even without authReferrerUrl.
    const nestedOAuth = encodeURIComponent('https://accounts.google.com/o/oauth2/v2/auth?client_id=1&redirect_uri=https%3A%2F%2Fnotion.so%2Fapi%2Fv3%2FgoogleCallback')
    expect(resolveExternalAuthHandoffUrls({ currentUrl: `https://accounts.google.com/v3/signin/identifier?continue=${nestedOAuth}`, authReferrerUrl: null })).toEqual({
      launchUrl: 'https://notion.so/', returnUrl: 'https://notion.so/', targetHost: 'notion.so',
    })
    // Search-engine referrer never overrides an explicit Google continue destination.
    expect(resolveExternalAuthHandoffUrls({ currentUrl: 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp', authReferrerUrl: 'https://www.bing.com/search?q=gemini' })).toEqual({
      launchUrl: 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp',
      returnUrl: 'https://gemini.google.com/app',
      targetHost: 'gemini.google.com',
    })
    // Any regular website can initiate external Chrome sign-in directly.
    expect(resolveExternalAuthHandoffUrls({ currentUrl: 'https://claude.ai/login', authReferrerUrl: null })).toEqual({
      launchUrl: 'https://claude.ai/login', returnUrl: 'https://claude.ai/', targetHost: 'claude.ai',
    })
    expect(resolveExternalAuthHandoffUrls({ currentUrl: 'https://x.com/i/flow/login', authReferrerUrl: null })).toEqual({
      launchUrl: 'https://x.com/i/flow/login', returnUrl: 'https://x.com/', targetHost: 'x.com',
    })
    expect(() => resolveExternalAuthHandoffUrls({ currentUrl: null, authReferrerUrl: null })).toThrow(/打开需要登录的网站/)
  })

  it('maps CDP cookies with SameSite and expiration fields while dropping non-target cookies and prefers Chrome over Edge', () => {
    expect(mapCdpCookiesForTarget([
      { name: 'user_session', value: 'gh-token', domain: '.github.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', session: false, expires: 1_900_000_000 },
      { name: '__Host-user_session_same_site', value: 'gh-host', domain: 'github.com', path: '/', secure: true, httpOnly: true, sameSite: 'Strict', session: true, expires: -1 },
      { name: 'user_session', value: 'partitioned-iframe', domain: '.github.com', path: '/', secure: true, httpOnly: true, partitionKey: { topLevelSite: 'https://other.example', hasCrossSiteAncestor: true } },
      { name: 'SID', value: 'google-secret', domain: '.google.com', path: '/', secure: true, httpOnly: true, sameSite: 'None', session: false, expires: 1_900_000_000 },
    ], 'github.com')).toEqual([
      { hostKey: '.github.com', name: 'user_session', value: 'gh-token', path: '/', secure: true, httpOnly: true, sameSite: 1, expiresAt: 1_900_000_000 },
      { hostKey: 'github.com', name: '__Host-user_session_same_site', value: 'gh-host', path: '/', secure: true, httpOnly: true, sameSite: 2 },
    ])
    expect(detectExternalAuthBrowser('win32', filePath => filePath.endsWith('chrome.exe') || filePath.endsWith('msedge.exe'), { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' })?.kind).toBe('chrome')
    expect(detectExternalAuthBrowser('win32', filePath => filePath.endsWith('msedge.exe'), { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' })?.kind).toBe('edge')
  })

  it('initializes dedicated clean auth profile, syncs only target cookies after window close, blocks concurrent runs and reports no_cookies', async () => {
    let releaseInteractive!: () => void
    const interactiveStarted = new Promise<void>(resolve => { releaseInteractive = resolve })
    let finishInteractive!: (value: { aborted: boolean }) => void
    const interactiveWait = new Promise<{ aborted: boolean }>(resolve => { finishInteractive = resolve })
    const importCookies = vi.fn().mockResolvedValue({ imported: 1, skipped: 0 })
    const service = new BrowserExternalAuthHandoffService({
      detectBrowser: () => ({ kind: 'chrome', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' }),
      profileBaseDir: tempRoot, settleDelayMs: 0,
      launchInteractiveBrowser: async (_browser, profileDir, url) => {
        expect(url).toBe('https://github.com/login')
        expect(JSON.parse(fsSync.readFileSync(path.join(profileDir, 'Default', 'Preferences'), 'utf8'))).toMatchObject({ session: { restore_on_startup: 1 }, background_mode: { enabled: false } })
        releaseInteractive()
        return await interactiveWait
      },
      readProfileCookies: async () => [
        { name: 'SID', value: 'google-only', domain: '.google.com', path: '/', secure: true, httpOnly: true },
        { name: 'user_session', value: 'gh-ok', domain: '.github.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', session: false, expires: 1_900_000_000 },
      ],
    })
    const input = { currentUrl: 'https://accounts.google.com/v3/signin/identifier', authReferrerUrl: 'https://github.com/login', validateUrl: (url: string) => url, importCookies }
    const firstRun = service.run(input)
    await interactiveStarted
    await expect(service.run(input)).rejects.toThrow(/正在等待完成/)
    finishInteractive({ aborted: false })
    expect(await firstRun).toEqual({ status: 'synced', targetHost: 'github.com', returnUrl: 'https://github.com/', importedCookies: 1, skippedCookies: 0, browser: 'chrome' })
    expect(importCookies).toHaveBeenCalledWith([expect.objectContaining({ hostKey: '.github.com', name: 'user_session', value: 'gh-ok' })])

    const emptyImport = vi.fn()
    const emptyService = new BrowserExternalAuthHandoffService({
      detectBrowser: () => ({ kind: 'chrome', executablePath: '/usr/bin/google-chrome' }),
      profileBaseDir: tempRoot, settleDelayMs: 0,
      launchInteractiveBrowser: async () => ({ aborted: false }),
      readProfileCookies: async () => [{ name: 'SID', value: 'google-only', domain: '.google.com', path: '/', secure: true, httpOnly: true }],
    })
    const emptyResult = await emptyService.run({ ...input, importCookies: emptyImport })
    expect(emptyResult).toMatchObject({ status: 'no_cookies', importedCookies: 0 })
    expect(emptyImport).not.toHaveBeenCalled()
  })

  it('supports direct Google login, cross-domain auth brokers via session history, and SPA localStorage sync', async () => {
    // 1. Direct Google sign-in syncs Google account cookies and adopts the final Google destination.
    const googleImport = vi.fn().mockResolvedValue({ imported: 2, skipped: 0 })
    const googleService = new BrowserExternalAuthHandoffService({
      detectBrowser: () => ({ kind: 'chrome', executablePath: '/usr/bin/google-chrome' }),
      profileBaseDir: tempRoot, settleDelayMs: 0,
      launchInteractiveBrowser: async (_b, _dir, url) => {
        expect(url).toBe('https://accounts.google.com/')
        return { aborted: false }
      },
      readSessionVisitedUrls: async () => ['https://accounts.google.com/v3/signin/identifier', 'https://myaccount.google.com/'],
      readProfileCookies: async () => [
        { name: 'SID', value: 'g-sid', domain: '.google.com', path: '/', secure: true, httpOnly: true },
        { name: '__Host-1PLSID', value: 'g-lsid', domain: 'accounts.google.com', path: '/', secure: true, httpOnly: true },
        { name: 'user_session', value: 'other-site', domain: '.github.com', path: '/', secure: true, httpOnly: true },
      ],
    })
    const googleRes = await googleService.run({
      currentUrl: 'https://accounts.google.com/v3/signin/identifier',
      authReferrerUrl: null,
      validateUrl: url => url,
      importCookies: googleImport,
    })
    expect(googleRes).toEqual({
      status: 'synced', targetHost: 'myaccount.google.com', returnUrl: 'https://myaccount.google.com/', importedCookies: 2, skippedCookies: 0, browser: 'chrome',
    })
    expect(googleImport).toHaveBeenCalledWith([
      expect.objectContaining({ hostKey: '.google.com', name: 'SID' }),
      expect.objectContaining({ hostKey: 'accounts.google.com', name: '__Host-1PLSID' }),
    ])

    // 2. Cross-domain auth broker (auth.openai.com -> chatgpt.com) discovers both hosts and excludes Google IDP cookies.
    const brokerImport = vi.fn().mockResolvedValue({ imported: 2, skipped: 0 })
    const brokerService = new BrowserExternalAuthHandoffService({
      detectBrowser: () => ({ kind: 'chrome', executablePath: '/usr/bin/google-chrome' }),
      profileBaseDir: tempRoot, settleDelayMs: 0,
      launchInteractiveBrowser: async () => ({ aborted: false }),
      readSessionVisitedUrls: async () => [
        'https://auth.openai.com/log-in',
        'https://accounts.google.com/o/oauth2/v2/auth',
        'https://chatgpt.com/',
      ],
      readProfileCookies: async () => [
        { name: 'SID', value: 'google-secret', domain: '.google.com', path: '/', secure: true, httpOnly: true },
        { name: 'oai_auth', value: 'broker-token', domain: 'auth.openai.com', path: '/', secure: true, httpOnly: true },
        { name: '__Secure-next-auth.session-token', value: 'app-token', domain: 'chatgpt.com', path: '/', secure: true, httpOnly: true },
      ],
    })
    const brokerRes = await brokerService.run({
      currentUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1',
      authReferrerUrl: 'https://auth.openai.com/log-in',
      validateUrl: url => url,
      importCookies: brokerImport,
    })
    expect(brokerRes).toEqual({
      status: 'synced', targetHost: 'chatgpt.com', returnUrl: 'https://chatgpt.com/', importedCookies: 2, skippedCookies: 0, browser: 'chrome',
    })
    expect(brokerImport).toHaveBeenCalledWith([
      expect.objectContaining({ hostKey: 'auth.openai.com', name: 'oai_auth' }),
      expect.objectContaining({ hostKey: 'chatgpt.com', name: '__Secure-next-auth.session-token' }),
    ])

    // 3. SPA localStorage-only auth sync reports synced even when 0 cookies are present.
    const spaCookieImport = vi.fn().mockResolvedValue({ imported: 0, skipped: 0 })
    const spaStorageImport = vi.fn().mockReturnValue(1)
    const spaService = new BrowserExternalAuthHandoffService({
      detectBrowser: () => ({ kind: 'chrome', executablePath: '/usr/bin/google-chrome' }),
      profileBaseDir: tempRoot, settleDelayMs: 0,
      launchInteractiveBrowser: async () => ({ aborted: false }),
      readProfileCookies: async () => [],
      readProfileLocalStorage: async (_b, _dir, origins) => {
        expect(origins).toContain('https://spa.example')
        return [{ origin: 'https://spa.example', entries: [['sb-auth-token', '{"access_token":"jwt"}']] }]
      },
    })
    const spaRes = await spaService.run({
      currentUrl: 'https://spa.example/login',
      authReferrerUrl: null,
      validateUrl: url => url,
      importCookies: spaCookieImport,
      importLocalStorage: spaStorageImport,
    })
    expect(spaRes).toMatchObject({ status: 'synced', targetHost: 'spa.example', returnUrl: 'https://spa.example/', importedCookies: 0 })
    expect(spaCookieImport).not.toHaveBeenCalled()
    expect(spaStorageImport).toHaveBeenCalledWith([{ origin: 'https://spa.example', entries: [['sb-auth-token', '{"access_token":"jwt"}']] }])
  })
})
