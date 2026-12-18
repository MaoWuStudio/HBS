// SPDX-License-Identifier: MPL-2.0
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { execFileSync } = require('node:child_process')

const project = path.resolve(__dirname, '../..')

async function check(directory) {
  const { app } = require('electron')
  const profile = path.join(directory, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  const timer = setTimeout(() => app.exit(2), 45_000)
  try {
    await app.whenReady()
    // Exercise the actual split Main output. Rebundling source with esbuild
    // hid the duplicated mutable schema state that broke the development app.
    // Only inspect dependencies of the active entry. Watch builds leave older
    // chunks on disk; a directory-wide export search can accidentally test them.
    const chunks = [], seen = new Set(), pending = [path.join(project, 'dist-electron/main.js')]
    while (pending.length) {
      const filename = pending.shift()
      if (seen.has(filename)) continue
      seen.add(filename)
      const source = fs.readFileSync(filename, 'utf8')
      chunks.push({ filename, source })
      for (const match of source.matchAll(/require\(["'](\.\/[^"']+\.js)["']\)/g)) pending.push(path.resolve(path.dirname(filename), match[1]))
    }
    const exported = name => {
      const declaration = new RegExp(`Object\\.defineProperty\\(exports,\\s*["']${name}["']`)
      const chunk = chunks.find(chunk => declaration.test(chunk.source))
      assert.ok(chunk, `Development Main export ${name} is unavailable. Start npm run dev to build the same split output used by the launcher, then rerun this check.`)
      return require(chunk.filename)[name]
    }
    const manager = exported('getExtensionManager')()
    await manager.installDirectory(path.join(project, 'build/plugins/browser-control'))
    assert.equal(await exported('ensureBrowserControlPlugin')(), true)
    const setup = await exported('getHeadlessBrowserSetup')()
    assert.equal(setup.enabled, true, 'Installed headless companion is not enabled by default')
    const sessionId = 'browser-build-check'
    exported('createSessionOnly')({ id: sessionId, title: 'Browser build check', createdAt: Date.now(), updatedAt: Date.now() })
    const assembly = await exported('resolveSessionRuntimeAssemblyForDispatch')(sessionId, { workspacePath: null })
    assert.ok(assembly?.mcpServerAssets.some(asset => asset.id === setup.serverId), 'Normal session assembly did not mount the headless companion')
    const projectTools = exported('projectHbsHarnessWorkspaceToolDefinitions')
    const browser = projectTools(['browser'])[0]
    fs.writeFileSync(path.join(directory, 'schemas.json'), JSON.stringify([browser], null, 2))
    assert.ok(browser?.inputSchema.properties?.action?.enum?.includes('tabs'), 'Built browser schema lost action/tabs')
    assert.ok(browser.inputSchema.required.includes('action'), 'Built browser schema lost required action')
    const surface = exported('compileRuntimeToolSurface')({ requestedAllowedToolsSource: 'profile-default', requestedAllowedTools: ['browser', 'present_browser'],
      capabilityEntries: ['browser', 'present_browser'].map(exported('createBuiltinCapability')) })
    assert.ok(surface.executableToolNames.includes('present_browser'), 'The normal turn surface dropped the presentation companion')
    const tools = [...projectTools(surface.executableToolNames)]
    assert.equal(tools.length, 2)
    const present = tools.find(tool => tool.name === 'present_browser')
    const targets = present?.inputSchema.properties?.target?.anyOf
    assert.ok(Array.isArray(targets), 'Built presentation schema lost its page targets')
    for (const [engine, identity] of Object.entries({
      embedded: ['engine', 'tabId'],
      companion: ['engine', 'profileId', 'tabId'],
      headless: ['engine', 'sessionId', 'connectionId', 'tabId'],
    })) {
      const target = targets.find(entry => entry.properties?.engine?.enum?.includes(engine))
      assert.deepEqual(target?.required?.slice().sort(), identity.sort(), `Lost ${engine} page identity`)
    }

    // Read the installed package's actual catalog. Host process authority and
    // page execution have their own native integration test; this probe checks
    // the full catalog through the compiled Core and Provider request path.
    const { Client } = require('@modelcontextprotocol/client')
    const { StdioClientTransport } = require('@modelcontextprotocol/client/stdio')
    exported('configureDefaultHostMcpTrustedRuntimeAuthority')({ isPackaged: false, appVersion: 'test' })
    const selected = manager.resolveMcpAsset(setup.serverId).asset
    const client = new Client({ name: 'hbs-schema-smoke', version: '1' }, { capabilities: {},
      versionNegotiation: { mode: { pin: '2026-07-28' }, probe: { maxRetries: 0 } }, supportedProtocolVersions: ['2026-07-28'] })
    let inspection
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: selected.args, cwd: directory,
        env: { ...process.env, ...selected.env, ELECTRON_RUN_AS_NODE: '1' } }))
      inspection = await client.listTools()
    } finally { await client.close() }
    assert.ok(inspection.tools.length > 0, 'Installed plugin returned no tools')
    assert.ok(inspection.tools.some(tool => tool.inputSchema.$schema), 'Fixture must include the real plugin JSON Schema dialect')
    const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/client/validators/ajv')
    const registrations = tools.map(definition => ({ capabilityId: `fixture:${definition.name}`, definition }))
    for (const tool of inspection.tools) {
      const definition = { name: `mcp_${tool.name}`, description: tool.description, inputSchema: tool.inputSchema }
      const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema)
      tools.push(definition)
      registrations.push({ capabilityId: `fixture:${definition.name}`, definition, schemaValidation: 'host', validate: args => {
        const result = validate(args)
        return { valid: result.valid, truncated: false, issues: result.valid ? [] : [{ code: 'external_schema', path: '', message: result.errorMessage }] }
      } })
    }

    let wire, requests = 0
    const server = http.createServer(async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      wire = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests += 1
      response.setHeader('Content-Type', 'text/event-stream')
      response.end(`data: ${JSON.stringify({ type: 'response.completed', sequence_number: 1, response: {
        id: 'resp_browser_build', object: 'response', created_at: 1, model: 'grok-4.7', status: 'completed', error: null, incomplete_details: null,
        output: requests === 1
          ? [{ id: 'fc_browser_build', type: 'function_call', call_id: 'call_browser_build', name: 'browser', arguments: '{"action":"tabs"}', status: 'completed' }]
          : [{ id: 'message_browser_build', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Browser conversation returned.', annotations: [] }] }],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      } })}\n\n`)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const provider = new (exported('ProviderManager'))()
    const route = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: 'xai', modelId: 'grok-4.7' }
    let lease
    try {
      provider.configureForExecutionRoute(route, { sessionId, providerConfig: { provider: 'xai', apiKey: 'local-fixture', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'grok-4.7' } })
      lease = provider.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute: route, model: 'grok-4.7' })
      assert.ok(lease.model, JSON.stringify(lease.error))
      const resolveTools = exported('createHbsHarnessToolResolver')({ sessionId, turnId: 'build-check', registrations,
        executionPort: { execute: async request => {
          assert.equal(request.toolName, 'browser'); assert.deepEqual(request.arguments, { action: 'tabs' })
          return { status: 'completed', content: [{ type: 'text', text: '{"tabs":[]}' }] }
        } },
      })
      const core = exported('createHarnessCore')({ model: lease.model, resolveTools })
      const events = []
      for await (const event of core.runTurn({ sessionId, turnId: 'build-check', message: [{ type: 'text', text: 'List browser tabs.' }] })) events.push(event)
      assert.equal(requests, 2, JSON.stringify(events))
      assert.ok(JSON.stringify(events).includes('Browser conversation returned.'), JSON.stringify(events))
      assert.deepEqual(wire.tools.find(tool => tool.name === 'browser').parameters, browser.inputSchema)
      assert.deepEqual(wire.tools.find(tool => tool.name === 'present_browser').parameters, present.inputSchema)
      for (const tool of inspection.tools) assert.deepEqual(wire.tools.find(item => item.name === `mcp_${tool.name}`).parameters, tool.inputSchema)
      fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify({ ok: true, toolNames: tools.map(tool => tool.name), xaiWireVerified: true, coreConversationReturned: true, defaultHeadlessServerId: setup.serverId }))
    } finally { lease?.release(); provider.stop(sessionId); await new Promise(resolve => server.close(resolve)) }
    clearTimeout(timer)
    app.exit(0)
  } catch (error) {
    fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify({ ok: false, error: String(error), stack: error.stack }))
    console.error(error)
    clearTimeout(timer)
    app.exit(1)
  }
}

if (process.argv[2] === '--electron-child') {
  void check(process.argv[3])
} else {
  const parent = path.join(project, '.tmp/test-artifacts')
  fs.mkdirSync(parent, { recursive: true })
  const directory = fs.mkdtempSync(path.join(parent, 'browser-runtime-build-'))
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  try {
    execFileSync(require('electron'), [__filename, '--electron-child', directory], { cwd: project, env, windowsHide: true, timeout: 50_000, stdio: 'pipe' })
    const report = JSON.parse(fs.readFileSync(path.join(directory, 'report.json'), 'utf8'))
    assert.equal(report.ok, true, JSON.stringify(report))
    console.log(`Built browser schemas and xAI Responses wire passed: ${report.toolNames.join(', ')}`)
    if (path.dirname(directory) === parent) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    console.error(`Browser build evidence: ${directory}`)
    console.error(fs.existsSync(path.join(directory, 'report.json')) ? fs.readFileSync(path.join(directory, 'report.json'), 'utf8') : String(error))
    process.exitCode = 1
  }
}
