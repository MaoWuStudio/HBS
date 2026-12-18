// SPDX-License-Identifier: MPL-2.0
import { parseArgs } from 'node:util'
import path from 'node:path'
import { Server } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { tools } from 'playwright-core/lib/coreBundle'
import { z } from 'playwright-core/lib/utilsBundle'
import { BrowserPageControl, BrowserActionNotStartedError } from './page-control.mjs'

// Version-pinned Playwright business adapter. No v1 MCP server/client or legacy wire is used here.
// Host supplies the same profile/artifact paths and arguments as before.
const { values } = parseArgs({ options: {
  headless: { type: 'boolean' }, isolated: { type: 'boolean' }, browser: { type: 'string' },
  'user-data-dir': { type: 'string' }, 'output-dir': { type: 'string' }, 'executable-path': { type: 'string' }, 'idle-timeout': { type: 'string' },
} })
const cli = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase()), value]))
// Match Playwright's CLI number parser: in particular, "0" must disable the timer.
if (cli.idleTimeout !== undefined) cli.idleTimeout = cli.idleTimeout ? Number(cli.idleTimeout) : undefined

async function main() {
  const config = await tools.resolveCLIConfigForMCP(cli, process.env)
  // The MCP process cwd is the installed package, not the conversation's
  // workspace. Artifact paths must be usable by Host file/image tools.
  config.filePaths = 'absolute'
  const pages = new BrowserPageControl()
  const definitions = tools.filteredTools(config).map(definition => {
    if (definition.schema.name === 'browser_take_screenshot') definition = { ...definition, schema: { ...definition.schema,
      inputSchema: definition.schema.inputSchema.extend({ filename: definition.schema.inputSchema.shape.filename.describe('Use a relative image name inside the HBS browser artifact directory, e.g. qa.png. A workspace destination outside that directory is not a screenshot output path. Use the returned absolute artifact path with view_image or deliver_artifact. Omit filename for inline image content as well.') }),
    } }
    return pages.wrap(definition)
  })
  let active, pending, shuttingDown
  const backend = () => pending ??= (async () => {
    const clientInfo = { clientName: 'HongBaoShu', clientVersion: '0.1.0', cwd: process.cwd() }
    const { browser, idleTimer } = await tools.createBrowserWithInfo(config, clientInfo, cli, { title: clientInfo.clientName, workspaceDir: clientInfo.cwd })
    let context
    const dispose = async () => {
      // Context close flushes context-owned artifacts before the browser disconnects.
      try { await context?.close() } finally { await browser.close() }
    }
    try {
      context = config.browser.isolated ? await browser.newContext(config.browser.contextOptions) : browser.contexts()[0] ?? await browser.newContext(config.browser.contextOptions)
      pages.bind(context)
      const instance = new tools.BrowserBackend(config, context, definitions, { idleTimer, dispose })
      await instance.initialize(clientInfo)
      active = instance
      instance.once('disconnected', () => { if (active === instance) { active = undefined; pending = undefined }; void instance.dispose().catch(console.error) })
      instance.on('dynamictoolschange', () => { void server.sendToolListChanged().catch(console.error) })
      return instance
    } catch (error) { await dispose().catch(console.error); throw error }
  })().catch(error => { pending = undefined; throw error })
  const close = () => shuttingDown ??= (async () => { await pending?.catch(() => undefined); await active?.dispose() })()
  const server = new Server({ name: 'hbs.browser-control', version: '0.1.0' }, {
    capabilities: { tools: { listChanged: true } }, supportedProtocolVersions: ['2026-07-28'],
  })
  server.setRequestHandler('tools/list', async () => ({
    tools: [...definitions.map(({ schema }) => {
      const readOnly = schema.type === 'readOnly' || schema.type === 'assertion'
      const localOrNavigation = ['browser_navigate', 'browser_navigate_back', 'browser_hover', 'browser_resize', 'browser_tabs', 'browser_emulate_media', 'browser_close'].includes(schema.name)
      return { name: schema.name, description: schema.description, inputSchema: z.toJSONSchema(schema.inputSchema),
        annotations: { title: schema.title, readOnlyHint: readOnly, destructiveHint: !readOnly && !localOrNavigation, openWorldHint: true } }
    }), ...active?.dynamicTools() ?? []], ttlMs: 0, cacheScope: 'private',
  }))
  server.setRequestHandler('tools/call', async (request, context) => {
    try {
      const instance = await backend(), args = request.params.arguments ?? {}
      pages.workspaceFiles.setChannel(request.params._meta?.['hbs.browser.workspaceFiles'])
      const parameters = request.params.name === 'browser_take_screenshot' && typeof args.filename === 'string' && !path.isAbsolute(args.filename)
        ? { ...args, filename: path.resolve(tools.outputDir({ config, cwd: process.cwd() }), args.filename) } : args
      const result = await pages.runModel(request.params.name, parameters, context.mcpReq.signal, signal => instance.callTool(request.params.name, parameters, signal), request.params._meta?.['hbs.browser.actionObservation'])
      if (request.params.name === 'browser_take_screenshot' && result.isError && result.content?.some(block => block.type === 'text' && block.text.includes('File access denied'))) {
        result.content = [...result.content, { type: 'text', text: 'Retry with a relative artifact filename such as qa.png or omit filename. Use the returned absolute path to inspect or deliver the image.' }]
      }
      const observed = await pages.metadata()
      const safeOrigin = raw => { if (typeof raw !== 'string' || !raw) return ''; try { const parsed = new URL(raw); return parsed.origin === 'null' ? '' : parsed.origin } catch { return '' } }
      const metadata = { ...observed, pages: observed.pages.map(page => page.privatePage ? { ...page, title: 'Private sign-in', url: safeOrigin(page.url) } : page) }
      const owner = request.params._meta?.['com.hongbaoshu/session']
      const references = owner && metadata.pages.map(page => ({ engine: 'headless', sessionId: owner.sessionId, connectionId: owner.connectionId, tabId: page.id }))
      return { ...result, _meta: { ...result._meta, 'hbs.browser': { ...metadata, ...(owner ? { sessionId: owner.sessionId, connectionId: owner.connectionId } : {}), ...(result.content?.some(block => block.type === 'image') ? { screenshotTabId: metadata.activeTabId } : {}) } },
        ...(references?.length ? { content: [...result.content ?? [], { type: 'text', text: 'HBS page references (for present_browser): ' + JSON.stringify(references) }] } : {}) }
    }
    catch (error) { return { isError: true, content: [{ type: 'text', text: `### Error\n${String(error)}` }],
      ...(error instanceof BrowserActionNotStartedError ? { _meta: { 'hbs.browser.actionOutcome': { targetStarted: false, reasonCode: 'browser_action_target_changed' } } } : {}) } }
  })
  const point = { x: z.number().finite(), y: z.number().finite() }
  const pageInput = z.discriminatedUnion('type', [
    z.object({ type: z.literal('click'), ...point, button: z.enum(['left','middle','right']).optional(), clickCount: z.union([z.literal(1), z.literal(2)]).optional() }).strict(),
    z.object({ type: z.literal('move'), ...point }).strict(),
    z.object({ type: z.literal('scroll'), deltaX: z.number().finite(), deltaY: z.number().finite() }).strict(),
    z.object({ type: z.literal('text'), text: z.string() }).strict(), z.object({ type: z.literal('key'), key: z.string() }).strict(),
    z.object({ type: z.literal('navigate'), url: z.string() }).strict(), z.object({ type: z.enum(['back', 'forward', 'reload']) }).strict(),
  ])
  const pageRequest = z.discriminatedUnion('operation', [
    z.object({ operation: z.literal('observeAction'), tabId: z.string(), toolName: z.string(), targetToken: z.string().min(1), arguments: z.record(z.string(), z.unknown()) }).strict(),
    z.object({ operation: z.literal('releaseObservation'), targetToken: z.string().min(1) }).strict(),
    z.object({ operation: z.literal('siteInfo'), tabId: z.string() }).strict(),
    z.object({ operation: z.literal('finishPrivate'), tabId: z.string() }).strict(),
    z.object({ operation: z.literal('createPrivateLogin'), tabId: z.string() }).strict(),
    z.object({ operation: z.literal('privateOffer'), tabId: z.string() }).strict(),
    z.object({ operation: z.literal('content'), tabId: z.string(), documentRevision: z.number().int().nonnegative().optional(), command: z.discriminatedUnion('action', [
      z.object({ action: z.enum(['text', 'restore', 'forms', 'privacy', 'language']) }).strict(),
      z.object({ action: z.literal('watchTranslation'), recordId:z.string(), heartbeatMs:z.number().positive().optional() }).strict(),
      z.object({ action: z.literal('applyDelta'), recordId:z.string(), paragraphs:z.array(z.object({ id:z.string(),text:z.string(),source:z.string() }).strict()) }).strict(),
      z.object({ action: z.literal('apply'), version: z.string().optional(), partial:z.boolean().optional(), language:z.string().optional(), recordId:z.string().optional(), mode:z.enum(['replace','bilingual']).optional(), hover:z.boolean().optional(), unmatchedIds:z.array(z.string()).optional(), paragraphs: z.array(z.object({id:z.string(),text:z.string(),source:z.string()}).strict()) }).strict(),
      z.object({ action: z.literal('readForm'), formId:z.string(), kind:z.enum(['account','card','address']) }).strict(),
      z.object({ action: z.literal('credentialFields'), selector:z.string().optional() }).strict(),
      z.object({ action: z.literal('credentialRead'), fieldId:z.string(), expectedOrigin:z.string() }).strict(),
      z.object({ action: z.literal('submitLogin'), formId:z.string(), expectedOrigin:z.string() }).strict(),
      z.object({ action: z.literal('fill'), formId:z.string(), kind:z.enum(['account','card','address']), values:z.record(z.string(),z.string()), addressMode:z.enum(['billing','shipping']).optional() }).strict(),
    ]) }).strict(),
    ...['state', 'frame', 'close'].map(operation => z.object({ operation: z.literal(operation), tabId: z.string() }).strict()),
    z.object({ operation: z.literal('control'), tabId: z.string(), action: z.enum(['pause', 'takeover', 'resume', 'finish']) }).strict(),
    z.object({ operation: z.literal('input'), tabId: z.string(), documentRevision: z.number().int().nonnegative(), input: pageInput }).strict(),
  ])
  server.setRequestHandler('hbs/browser', { params: pageRequest }, (input, context) => pages.request(input, context.mcpReq.signal))
  server.onerror = error => console.error(error)
  server.onclose = () => { void close().catch(console.error) }
  const handle = serveStdio(() => server, { legacy: 'reject', onerror: error => console.error(error) })
  process.stdin.once('end', () => { void handle.close().then(close).then(() => process.exit(0), error => { console.error(error); process.exit(1) }) })
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
