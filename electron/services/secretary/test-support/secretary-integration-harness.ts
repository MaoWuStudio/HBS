// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import fs from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import path from 'node:path'
import { PassThrough, type Duplex } from 'node:stream'
import { setImmediate as nextImmediate } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { parseAuxiliarySettings, type AuxiliaryTarget } from '@shared/providers/auxiliaryRouting'
import type { EmailSocketConnector } from '../secretary-email-client'
import type { GithubHttpTransport } from '../secretary-github-client'

const storage = vi.hoisted(() => ({ root: '' }))
export { storage }

vi.mock('electron', async (importOriginal) => ({
  ...await importOriginal<typeof import('electron')>(),
  app: undefined,
  BrowserWindow: undefined,
  dialog: undefined,
  ipcMain: undefined,
  Notification: undefined,
  nativeTheme: (await import('../../../test-support/electron-mock')).createElectronMock().electronMock.nativeTheme,
  safeStorage: undefined,
  session: undefined,
  shell: undefined,
  net: { fetch: globalThis.fetch },
}))

vi.mock('../../persistence/app-storage-paths', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../persistence/app-storage-paths')>(),
  resolveAppStorageBaseDir: () => storage.root,
  resolveAppStorageBaseDirAsync: async () => storage.root,
}))

import { updateConfig } from '../../config/config-store'
import { getExtensionManager } from '../../extensions/extension-manager-instance'
import { currentScheduledTaskService, installScheduledTaskService } from '../../harness/schedules/scheduled-task-service'
import { closeDatabase, createSession, getDb } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { ownerOnlySecretStoreTestHooks } from '../../persistence/owner-only-secret-store'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { discoveryRequest, refreshDiscovery, startDiscovery } from '../discovery'
import { secretaryRequest, stopSecretaryServices } from '../secretary-runtime'
import { secretaryWorkTestHooks } from '../secretary-work-service'
import type { BrowserWorkbenchService } from '../../browser/browser-workbench-service'

export const SECRETARY_TEST_ARTIFACT_PARENT = path.resolve('.tmp/test-artifacts')

export function createWebSpecialist() {
  return secretaryRequest('saveSpecialist', {
    id: 'web',
    name: '网页与资讯分身',
    description: '检索网页',
    allowedTools: [
      'browser',
      'web_search',
      'web_fetch',
      'view_image',
      'file_read',
      'secretary_history',
      'secretary_avatar',
      'secretary_presence',
      'secretary_reaction',
    ],
  })
}

export function createPcmWavBuffer(dataByteLength: number, sampleRate = 8000): Buffer {
  const bytes = Buffer.alloc(44 + dataByteLength)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(dataByteLength, 40)
  return bytes
}

export function installSecretaryIntegrationLifecycle(options: {
  prefix?: string
  installScheduler?: boolean
} = {}): void {
  const prefix = options.prefix ?? 'secretary-'
  const installScheduler = options.installScheduler ?? true

  beforeEach(async () => {
    fs.mkdirSync(SECRETARY_TEST_ARTIFACT_PARENT, { recursive: true })
    storage.root = fs.mkdtempSync(path.join(SECRETARY_TEST_ARTIFACT_PARENT, prefix))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(storage.root, 'local-space'))
    await getExtensionManager().installDirectory(path.resolve('plugins/secretary'), {
      bundledPackageId: 'hbs.secretary',
    })
    if (installScheduler) {
      installScheduledTaskService({
        database: getDb,
        deliver: vi.fn(),
        onError: (error) => { throw error },
      })
    }
  })

  afterEach(async () => {
    // Let bindSecretaryQueue's queued recovery run while its fixture database is still open.
    await nextImmediate()
    stopSecretaryServices()
    if (installScheduler) currentScheduledTaskService()?.shutdown()
    await closeDatabase()
    vi.unstubAllEnvs()
    if (path.dirname(storage.root) !== SECRETARY_TEST_ARTIFACT_PARENT) {
      throw new Error('Invalid test path')
    }
    await fs.promises.rm(storage.root, { recursive: true, force: true, maxRetries: 3 })
  })
}

export interface FakeGithubPull {
  number: number
  title: string
  state: string
  draft: boolean
  user: { login: string }
  head: { sha: string; ref: string }
  base: { ref: string }
  html_url: string
  updated_at: string
  body: string
  mergeable: boolean
  mergeable_state: string
  additions: number
  deletions: number
  changed_files: number
}

export function createFakeGithubWorkServer(initialPulls: FakeGithubPull[]) {
  const apiCalls: { method: string; url: string; ifNoneMatch?: string; body?: unknown }[] = []
  let currentEtag = '"etag-v1"'
  const openPulls: FakeGithubPull[] = [...initialPulls]

  const transport: GithubHttpTransport = async (req) => {
    apiCalls.push({
      method: req.method,
      url: req.url,
      ifNoneMatch: req.headers['if-none-match'],
      body: req.body ? JSON.parse(req.body) : undefined,
    })
    const u = new URL(req.url)
    if (u.pathname === '/user') {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          login: 'hbs-assistant-bot',
          name: 'HBS Assistant',
          html_url: 'https://github.com/hbs-assistant-bot',
        }),
      }
    }
    if (req.method === 'GET' && u.pathname === '/repos/org/hbs/pulls') {
      if (req.headers['if-none-match'] === currentEtag) {
        return { status: 304, headers: { etag: currentEtag }, text: '' }
      }
      return { status: 200, headers: { etag: currentEtag }, text: JSON.stringify(openPulls) }
    }
    if (req.method === 'GET' && /^\/repos\/org\/hbs\/pulls\/\d+$/u.test(u.pathname)) {
      const num = Number(u.pathname.split('/').pop())
      const pr = openPulls.find((item) => item.number === num) ?? openPulls[0]
      return { status: 200, headers: {}, text: JSON.stringify(pr) }
    }
    if (req.method === 'GET' && u.pathname.endsWith('/files')) {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify([
          { filename: 'src/auth.ts', status: 'modified', additions: 12, deletions: 3, patch: '@@ -1,3 +1,12 @@' },
        ]),
      }
    }
    if (req.method === 'GET' && u.pathname.includes('/check-runs')) {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ check_runs: [{ name: 'unit-tests', status: 'completed', conclusion: 'success' }] }),
      }
    }
    if (req.method === 'GET' && u.pathname.endsWith('/comments')) {
      return { status: 200, headers: {}, text: '[]' }
    }
    if (req.method === 'PUT' && u.pathname.endsWith('/merge')) {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ merged: true, sha: 'merged42sha', message: 'Pull Request successfully merged' }),
      }
    }
    if (req.method === 'POST' && u.pathname.endsWith('/reviews')) {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ id: 901, state: 'APPROVED', html_url: 'https://github.com/org/hbs/pull/42#pullrequestreview-901' }),
      }
    }
    if (req.method === 'PATCH' && /^\/repos\/org\/hbs\/pulls\/\d+$/u.test(u.pathname)) {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ state: 'closed', html_url: 'https://github.com/org/hbs/pull/43' }),
      }
    }
    if (req.method === 'POST' && u.pathname.endsWith('/comments')) {
      return { status: 201, headers: {}, text: JSON.stringify({ id: 501 }) }
    }
    return { status: 404, headers: {}, text: JSON.stringify({ message: 'Not Found' }) }
  }

  return {
    apiCalls,
    openPulls,
    transport,
    setEtag: (etag: string) => { currentEtag = etag },
  }
}

export function buildUtf8Rfc822Email(from: string, subject: string, body: string, msgId: string): Buffer {
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`
  return Buffer.from([
    `From: ${from}`,
    'To: <bot@hbs.example>',
    `Subject: ${encodedSubject}`,
    `Message-ID: ${msgId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(body, 'utf8').toString('base64'),
  ].join('\r\n'), 'utf8')
}

export function createFakeEmailServer(initialMailbox: { uid: number; flags: string[]; raw: Buffer }[]) {
  const mailbox = [...initialMailbox]
  const sentEmails: { mailFrom: string; rcptTo: string; rawData: string }[] = []
  let idleServerWrite: ((line: string) => void) | undefined

  const connector: EmailSocketConnector = async ({ protocol }) => {
    const clientSide = new PassThrough()
    const serverSide = new PassThrough()
    const duplex = Object.assign(new PassThrough(), {
      write: clientSide.write.bind(clientSide),
      end: clientSide.end.bind(clientSide),
      destroy: () => { clientSide.destroy(); serverSide.destroy(); return duplex },
      on: serverSide.on.bind(serverSide),
      once: serverSide.once.bind(serverSide),
      removeAllListeners: serverSide.removeAllListeners.bind(serverSide),
    })

    if (protocol === 'imap') {
      let inIdle = false
      let idleTag = ''
      let lineBuf = ''
      const send = (text: string) => serverSide.write(text)
      send('* OK IMAP4rev1 Ready\r\n')
      clientSide.on('data', (chunk: Buffer) => {
        lineBuf += chunk.toString('utf8')
        let idx: number
        while ((idx = lineBuf.indexOf('\r\n')) >= 0) {
          const line = lineBuf.slice(0, idx)
          lineBuf = lineBuf.slice(idx + 2)
          if (inIdle) {
            if (line.toUpperCase() === 'DONE') {
              inIdle = false
              send(`${idleTag} OK IDLE terminated\r\n`)
            }
            continue
          }
          const space = line.indexOf(' ')
          const tag = line.slice(0, space)
          const cmd = line.slice(space + 1)
          if (/^CAPABILITY/iu.test(cmd)) {
            send('* CAPABILITY IMAP4rev1 IDLE MOVE\r\n')
            send(`${tag} OK CAPABILITY completed\r\n`)
          } else if (/^LOGIN\b/iu.test(cmd)) {
            send(`${tag} OK LOGIN completed\r\n`)
          } else if (/^SELECT\b/iu.test(cmd)) {
            const uidNext = (mailbox.at(-1)?.uid ?? 0) + 1
            send(`* ${mailbox.length} EXISTS\r\n* OK [UIDVALIDITY 100] UIDs valid\r\n* OK [UIDNEXT ${uidNext}] Predicted next UID\r\n${tag} OK [READ-WRITE] SELECT completed\r\n`)
          } else if (/^IDLE\b/iu.test(cmd)) {
            inIdle = true
            idleTag = tag
            idleServerWrite = send
            send('+ idling\r\n')
          } else if (/^UID SEARCH UID (\d+):\*/iu.test(cmd)) {
            const minUid = Number(cmd.match(/UID SEARCH UID (\d+):\*/iu)![1])
            const hits = mailbox.filter((m) => m.uid >= minUid).map((m) => m.uid)
            send(`* SEARCH${hits.length ? ' ' + hits.join(' ') : ''}\r\n${tag} OK SEARCH completed\r\n`)
          } else if (/^UID SEARCH CHARSET\b/iu.test(cmd)) {
            send(`${tag} NO [BADCHARSET] Charset search requires fallback\r\n`)
          } else if (/^UID SEARCH ALL\b/iu.test(cmd)) {
            const hits = mailbox.map((m) => m.uid)
            send(`* SEARCH${hits.length ? ' ' + hits.join(' ') : ''}\r\n${tag} OK SEARCH completed\r\n`)
          } else if (/^UID SEARCH UNSEEN/iu.test(cmd)) {
            const hits = mailbox.filter((m) => !m.flags.includes('\\Seen')).map((m) => m.uid)
            send(`* SEARCH${hits.length ? ' ' + hits.join(' ') : ''}\r\n${tag} OK SEARCH completed\r\n`)
          } else if (/^UID FETCH ([\d,]+)/iu.test(cmd)) {
            const requested = cmd.match(/^UID FETCH ([\d,]+)/iu)![1].split(',').map(Number)
            for (const m of mailbox.filter((item) => requested.includes(item.uid))) {
              serverSide.write(`* ${m.uid} FETCH (UID ${m.uid} FLAGS (${m.flags.join(' ')}) BODY[] {${m.raw.length}}\r\n`)
              serverSide.write(m.raw)
              serverSide.write(')\r\n')
            }
            send(`${tag} OK FETCH completed\r\n`)
          } else if (/^UID STORE (\d+) \+FLAGS\.SILENT \(\\Seen\)/iu.test(cmd)) {
            const uid = Number(cmd.match(/^UID STORE (\d+)/iu)![1])
            const target = mailbox.find((m) => m.uid === uid)
            if (target && !target.flags.includes('\\Seen')) target.flags.push('\\Seen')
            send(`${tag} OK STORE completed\r\n`)
          } else if (/^UID MOVE\b/iu.test(cmd)) {
            send(`${tag} OK MOVE completed\r\n`)
          } else if (/^LOGOUT/iu.test(cmd)) {
            send(`* BYE Logging out\r\n${tag} OK LOGOUT completed\r\n`)
          } else {
            send(`${tag} OK Command completed\r\n`)
          }
        }
      })
    } else {
      let inData = false
      let dataBuf = ''
      let mailFrom = ''
      let rcptTo = ''
      let lineBuf = ''
      const send = (text: string) => serverSide.write(text)
      send('220 smtp.example ESMTP Ready\r\n')
      clientSide.on('data', (chunk: Buffer) => {
        lineBuf += chunk.toString('utf8')
        let idx: number
        while ((idx = lineBuf.indexOf('\r\n')) >= 0) {
          const line = lineBuf.slice(0, idx)
          lineBuf = lineBuf.slice(idx + 2)
          if (inData) {
            if (line === '.') {
              inData = false
              sentEmails.push({ mailFrom, rcptTo, rawData: dataBuf })
              dataBuf = ''
              send('250 2.0.0 Queued\r\n')
            } else {
              dataBuf += line + '\r\n'
            }
            continue
          }
          if (/^EHLO\b/iu.test(line)) send('250-smtp.example\r\n250 AUTH PLAIN LOGIN\r\n')
          else if (/^AUTH PLAIN\b/iu.test(line)) send('235 2.7.0 Authentication successful\r\n')
          else if (/^MAIL FROM:/iu.test(line)) { mailFrom = line; send('250 OK\r\n') }
          else if (/^RCPT TO:/iu.test(line)) { rcptTo = line; send('250 OK\r\n') }
          else if (/^DATA$/iu.test(line)) { inData = true; send('354 End data with <CR><LF>.<CR><LF>\r\n') }
          else if (/^QUIT$/iu.test(line)) send('221 Bye\r\n')
          else send('250 OK\r\n')
        }
      })
    }
    return duplex as unknown as Duplex
  }

  return {
    mailbox,
    sentEmails,
    connector,
    getIdleWriter: () => idleServerWrite,
  }
}

export const TEST_EMAIL_ACCOUNT_CONFIG = {
  emailAddress: 'bot@hbs.example',
  password: 'app-secret-password',
  imapHost: 'imap.hbs.example',
  imapPort: 993,
  imapTls: true,
  smtpHost: 'smtp.hbs.example',
  smtpPort: 465,
  smtpTls: true,
} as const

export function createTestGithubPull(overrides: Partial<FakeGithubPull> & { number: number; title: string; sha: string; ref: string }): FakeGithubPull {
  const { number, title, sha, ref, ...rest } = overrides
  return {
    number,
    title,
    state: 'open',
    draft: false,
    user: { login: 'alice' },
    head: { sha, ref },
    base: { ref: 'main' },
    html_url: `https://github.com/org/hbs/pull/${number}`,
    updated_at: '2026-12-04T01:00:00Z',
    body: '',
    mergeable: true,
    mergeable_state: 'clean',
    additions: 12,
    deletions: 3,
    changed_files: 1,
    ...rest,
  }
}

export async function withWorkAccountTestHooks<T>(run: () => Promise<T>): Promise<T> {
  ownerOnlySecretStoreTestHooks.setEncryptionKey(Buffer.alloc(32, 1))
  ownerOnlySecretStoreTestHooks.setWindowsAclHardener(() => {})
  try {
    return await run()
  } finally {
    secretaryWorkTestHooks.stopAll()
    secretaryWorkTestHooks.setGithubTransport(undefined)
    secretaryWorkTestHooks.setEmailSocketConnector(undefined)
    ownerOnlySecretStoreTestHooks.setEncryptionKey(undefined)
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(undefined)
  }
}

export function writeNotesBackgroundPlugin(root: string): string {
  fs.mkdirSync(path.join(root, 'ui'), { recursive: true })
  fs.writeFileSync(path.join(root, 'ui/index.html'), '<main>Notes</main>')
  fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({
    $schema: AGENT_PLUGIN_SCHEMA,
    name: 'notes',
    version: '1.0.0',
    extensions: {
      'com.hongbaoshu': {
        schemaVersion: 1,
        displayName: '笔记',
        contributes: {
          apps: [{ id: 'notes', title: '笔记', entry: 'ui/index.html', requirements: [{ capability: 'backgroundTasksV1', access: 'read-write' }] }],
          backgroundTasks: [{
            id: 'summary',
            title: '章节摘要',
            description: '生成摘要',
            version: '1',
            appId: 'notes',
            capability: 'text.generate',
            instruction: '摘要',
            triggers: ['event'],
            inputSchema: { type: 'object' },
          }],
        },
      },
    },
  }))
  return root
}

export function writeCalendarExtensionPlugin(directory: string): string {
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'plugin.json'), JSON.stringify({
    $schema: AGENT_PLUGIN_SCHEMA,
    name: 'example.calendar',
    version: '1.0.0',
    extensions: {
      'com.hongbaoshu': {
        schemaVersion: 1,
        contributes: { assistantExtensions: { specialists: [{ id: 'calendar', name: '日历', description: '整理日程' }] } },
      },
    },
  }))
  return directory
}

export function createFakeBrowserWorkbenchHost(onSearch: (req: { tabId: string; sessionId: string; workspaceId: null; query: string }) => void) {
  const tabs: { id: string; sessionId: string | null; url: string | null }[] = []
  let activeTabId: string | null = null
  const service = {
    validateUserLink: (url: string) => url,
    search: async (req: { tabId: string; sessionId: string; workspaceId: null; query: string }) => {
      onSearch(req)
      return { tabs, activeTabId }
    },
    getState: () => ({ tabs, activeTabId }),
    createTab: async (req: { sessionId?: string | null; url?: string }) => {
      const created = { id: 'tab-1', sessionId: req.sessionId ?? null, url: req.url ?? null }
      tabs.push(created)
      activeTabId = created.id
      return { tabs, activeTabId }
    },
    selectTab: (id: string) => { activeTabId = id; return { tabs, activeTabId } },
    open: async (req: { tabId?: string; url: string }) => {
      const target = tabs.find((t) => t.id === req.tabId)
      if (target) target.url = req.url
      return { tabs, activeTabId }
    },
    publishControlActivity: () => {},
  } as unknown as BrowserWorkbenchService
  return { tabs, service }
}

export function insertToolCallsMessage(
  sessionId: string,
  id: string,
  sequence: number,
  calls: unknown[],
  text = '',
  role = 'assistant',
  complete = 1,
): void {
  getDb().prepare('INSERT INTO messages(session_id,id,history_sequence,role,content,timestamp,is_complete,tool_calls) VALUES(?,?,?,?,?,?,?,?)')
    .run(sessionId, id, sequence, role, text, sequence, complete, JSON.stringify(calls))
}

export function createSecretaryLoopbackHarness() {
  const requests: { path: string; model: string; body: string }[] = []
  let respond: (response: ServerResponse, url: string) => void = () => {}
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += String(part)
    const url = req.url ?? ''
    requests.push({ path: url, body, model: JSON.parse(body).model })
    respond(res, url)
  })
  const modelId = 'deepseek-chat'
  const a = { provider: 'primary-a', modelId }
  const b = { provider: 'deepseek', modelId, thinkingTier: 'off' }
  const c = { provider: 'research-c', modelId }
  const workspace = path.resolve('.tmp/test-artifacts/discovery')
  const discoveryConfig = {
    mode: 'proactive',
    workspacePaths: [workspace],
    sessionIds: Array<string>(),
    userOnly: true,
    start: '00:00',
    end: '00:00',
    intervalMinutes: 10,
  }
  const read = () => discoveryRequest({ action: 'read' })
  const retry = () => discoveryRequest({ action: 'retry' })
  const suggest = (evidence: string) => ({
    source: 0,
    evidence,
    title: '日本出行',
    reason: '可能想去日本',
    intent: '旅行',
    object: '日本',
    period: '',
  })

  function reply(res: ServerResponse, content: string) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({
      id: 'answer',
      object: 'chat.completion.chunk',
      model: modelId,
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } },
    }) + '\n\ndata: [DONE]\n\n')
  }

  function configure(targets: AuxiliaryTarget[]) {
    updateConfig({
      auxiliaryRouting: parseAuxiliarySettings({
        groups: [{ id: 'combined', name: '本机优先', targets }],
        default: { mode: 'group', groupId: 'combined', localOnly: true },
        tasks: { research: { mode: 'model', target: c } },
      }),
    })
  }

  function discoveryHost() {
    let owner: string | undefined = 'synthetic-secretary'
    const accept = vi.fn(() => 'travel')
    const ports = {
      db: getDb,
      owner: () => owner,
      changed: vi.fn(),
      accept,
      targets: () => [{ id: 'travel', title: '日本出行' }],
    }
    let stop = startDiscovery(ports)
    const configureDiscovery = (settings = discoveryConfig) => discoveryRequest({ action: 'configure', settings })
    return {
      stop: () => stop(),
      configureDiscovery,
      accept,
      changeOwner: (next?: string) => { owner = next; refreshDiscovery() },
      restart: async () => { stop(); await closeDatabase(); stop = startDiscovery(ports) },
    }
  }

  async function seedChat(id: string, texts: string[], start = Date.now(), folder = workspace) {
    const end = start + texts.length * 2
    createSession({
      id,
      title: id,
      createdAt: start,
      updatedAt: end,
      metadata: { preferredWorkspacePath: folder },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save({
      id,
      revision: 0,
      schemaVersion: 1,
      createdAt: start,
      updatedAt: end,
      modelId,
      systemPrompt: 'private system message',
      messages: texts.flatMap((text, index) => [
        { id: 'user-' + index, role: 'user' as const, createdAt: start + 2 * index, content: [{ type: 'text' as const, text }] },
        { id: 'assistant-' + index, role: 'assistant' as const, createdAt: start + 2 * index + 1, content: [{ type: 'text' as const, text: 'private assistant reply' }] },
      ]),
      turns: texts.map((_, index) => ({
        id: 'turn-' + index,
        status: 'completed',
        startedAt: start + 2 * index,
        completedAt: start + 2 * index + 1,
        inputMessageId: 'user-' + index,
        assistantMessageId: 'assistant-' + index,
        outputMessageIds: ['assistant-' + index],
      })),
      contextCheckpoints: [],
    }, null)
  }

  function installLifecycle() {
    beforeAll(async () => {
      fs.mkdirSync(SECRETARY_TEST_ARTIFACT_PARENT, { recursive: true })
      storage.root = fs.mkdtempSync(path.join(SECRETARY_TEST_ARTIFACT_PARENT, 'secretary-routes-'))
      vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(storage.root, 'local-space'))
      const address = await listenOnFetchLoopback(server)
      await getExtensionManager().installDirectory(path.resolve('plugins/secretary'), {
        bundledPackageId: 'hbs.secretary',
      })
      updateConfig({
        activeMode: 'api',
        providers: Object.fromEntries([a, b, c].map(({ provider }) => [provider, {
          localRuntime: { engine: 'compatible', startup: 'connect' },
          defaultModel: modelId,
          modelAllowlist: [modelId],
          openaiProtocol: 'chat_completions',
          baseUrl: 'http://127.0.0.1:' + address.port + '/' + provider + '/v1',
        }])),
      })
    })

    afterAll(async () => {
      stopSecretaryServices()
      server.closeAllConnections()
      server.close()
      await closeDatabase()
      vi.unstubAllEnvs()
      if (path.dirname(storage.root) !== SECRETARY_TEST_ARTIFACT_PARENT) {
        throw new Error('Invalid fixture')
      }
      fs.rmSync(storage.root, { recursive: true, force: true })
    })
  }

  return {
    requests,
    modelId,
    a,
    b,
    c,
    workspace,
    discoveryConfig,
    read,
    retry,
    suggest,
    reply,
    configure,
    discoveryHost,
    seedChat,
    installLifecycle,
    setResponder: (fn: (response: ServerResponse, url: string) => void) => { respond = fn },
  }
}
