// SPDX-License-Identifier: MPL-2.0
import { buildBrowserPlugin } from '../../plugins/browser/build.mjs'
import { buildTerminalPlugin } from '../../plugins/terminal/build.mjs'
import { buildDiffPlugin } from '../../plugins/diff/build.mjs'
import { buildSecretaryPlugin } from '../../plugins/secretary/build.mjs'
import { buildOfficePlugin } from '../../plugins/office/build.mjs'
import { buildPluginUi } from './build-plugin-ui.mjs'

// Each package owns a separate destination and any staging/publication locks.
// Finish independent publications and their cleanup before reporting failures.
const surfaces = process.argv.includes('--control-packages-only') ? [] : [
  buildPluginUi(),
  buildBrowserPlugin(),
  buildTerminalPlugin(),
  buildDiffPlugin(),
  buildOfficePlugin(),
  buildSecretaryPlugin(),
]
const builds = await Promise.allSettled([
  ...surfaces,
  import('./build-browser-control-plugin.mjs'),
  import('./build-computer-use-plugin.mjs'),
])
const failures = []
for (const result of builds) {
  if (result.status === 'rejected') failures.push(result.reason)
  else if (typeof result.value === 'string') console.log(result.value)
}
if (failures.length) throw new AggregateError(failures, 'Bundled plugin build failed')
