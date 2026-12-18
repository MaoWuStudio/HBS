// SPDX-License-Identifier: MPL-2.0
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const marker = process.env.HBS_RECOVERY_GRACEFUL_MARKER
const run = process.env.HBS_FULL_APP_RUN
const fixture = process.env.HBS_RECOVERY_BOOTSTRAP
if (!marker || !run || !fixture || path.dirname(path.resolve(marker)) !== path.resolve(run)) {
  throw new Error('Isolated recovery marker and bootstrap are required')
}
app.on('before-quit', () => fs.appendFileSync(marker, 'before-quit\n'))
app.on('will-quit', () => fs.appendFileSync(marker, 'will-quit\n'))
require(fixture)
