// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { cleanPluginBuildDirectory, publishPluginDirectory } from './publish-plugin-directory.mjs'

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const output = path.join(project, 'build/plugins/browser-control')
const checking = process.argv.includes('--check')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const manifest = JSON.parse(await fs.readFile(path.join(project, 'plugins/browser-control/plugin.json'), 'utf8'))
await fs.mkdir(path.dirname(output), { recursive: true })
if (path.relative(await fs.realpath(project), await fs.realpath(path.dirname(output))) !== path.join('build', 'plugins')) throw new Error('Plugin output redirects outside this repository')
const destination = await fs.mkdtemp(path.join(project, 'build/.browser-control-'))
try {
await fs.mkdir(path.join(destination, '.hbs'), { recursive: true })
await fs.mkdir(path.join(destination, 'runtime'), { recursive: true })
await fs.mkdir(path.join(destination, 'tools'), { recursive: true })
await fs.writeFile(path.join(destination, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`)
const hbsMeta = manifest?.extensions?.['com.hongbaoshu']
for (const icon of [hbsMeta?.icon, hbsMeta?.iconDark]) {
  if (typeof icon === 'string' && icon) { await fs.mkdir(path.dirname(path.join(destination, icon)), { recursive: true }); await fs.copyFile(path.join(project, 'plugins/browser-control', icon), path.join(destination, icon)) }
}
await fs.cp(path.join(project, 'plugins/browser-control/companion-extension'), path.join(destination, 'companion-extension'), { recursive: true, filter: name => !name.endsWith('.d.mts') })
await build({ absWorkingDir: project, entryPoints: ['electron/services/browser/companion/companion-native-host.ts'], outfile: path.join(destination, 'runtime/companion-native-host.cjs'), bundle: true, platform: 'node', format: 'cjs' })
await fs.copyFile(path.join(project, 'plugins/browser-control/mcp.json'), path.join(destination, 'mcp.json'))
await build({ absWorkingDir: project, entryPoints: ['plugins/browser-control/src/mcp.mjs'], outfile: path.join(destination, 'runtime/mcp.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['playwright-core'], tsconfig: path.join(project, 'tsconfig.json') })
await fs.copyFile(path.join(project, 'node_modules/@modelcontextprotocol/server/LICENSE'), path.join(destination, 'runtime/MCP-SDK-LICENSE'))
const schema = await build({ absWorkingDir: project, entryPoints: ['plugins/browser-control/src/tool.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const tool = await import(`data:text/javascript;base64,${Buffer.from(schema.outputFiles[0].contents).toString('base64')}`)
await fs.writeFile(path.join(destination, 'tools/browser.json'), JSON.stringify({ name: tool.BROWSER_TOOL_NAME, description: tool.BROWSER_TOOL_DESCRIPTION, parameters: tool.createBrowserToolParameters() }))
await fs.writeFile(path.join(destination, 'tools/present-browser.json'), JSON.stringify({ name: tool.PRESENT_BROWSER_TOOL_NAME, description: tool.PRESENT_BROWSER_TOOL_DESCRIPTION, parameters: tool.createBrowserPresentationParameters() }))
// The stdio entry bundles the HBS server. Its only external browser runtime
// must resolve inside the installed plugin, even outside the source checkout.
await fs.cp(path.join(project, 'node_modules/playwright-core'), path.join(destination, 'runtime/node_modules/playwright-core'), {
  recursive: true, dereference: true,
})
await fs.cp(path.join(project, 'plugins/browser-control/ui'), path.join(destination, 'ui'), { recursive: true })
await build({ absWorkingDir: project, entryPoints: ['plugins/browser-control/ui/activity.js'], outfile: path.join(destination, 'ui/activity.js'), bundle: true, platform: 'browser', format: 'iife' })
await fs.cp(path.join(project, 'plugins/browser-control/skills'), path.join(destination, 'skills'), { recursive: true })
try {
  await fs.cp(path.join(project, 'plugins/browser-control/locales'), path.join(destination, 'locales'), { recursive: true })
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
const files = {}
async function visit(relative = '') {
  for (const entry of (await fs.readdir(path.join(destination, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const filename = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) await visit(filename)
    else if (entry.isFile()) {
      let bytes = await fs.readFile(path.join(destination, filename))
      if ((/^(ui|skills|locales)\//u.test(filename) && /\.(html|js|css|md|json|svg)$/u.test(filename)) || /\.svg$/iu.test(filename)) {
        bytes = Buffer.from(bytes.toString('utf8').replace(/\r\n/gu, '\n'))
        await fs.writeFile(path.join(destination, filename), bytes)
      }
      files[filename] = hash(bytes)
    }
    else throw new Error(`Unsupported plugin resource: ${filename}`)
  }
}
await visit()
const integrity = JSON.stringify({ schemaVersion: 1, files })
await fs.writeFile(path.join(destination, '.hbs/integrity.json'), integrity)
await publishPluginDirectory(destination, output, {
  checking, staleMessage: 'Browser build output is stale. Run npm run build:browser-plugin.',
})
console.info(`Browser control plugin: ${output} (${Object.keys(files).length} files). Uses public Host tools and MCP declarations.`)

} finally {
  await cleanPluginBuildDirectory(destination)
}
