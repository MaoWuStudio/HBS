// SPDX-License-Identifier: MPL-2.0
const { app, BrowserWindow } = require('electron')
const path = require('node:path')

// The runner supplies a newly-created directory; this process never opens HBS's
// real main entry, credentials, database or profile.
const directory = process.env.HBS_CHAT_UI_FIXTURE_DIRECTORY
if (!directory || !path.isAbsolute(directory)) throw new Error('Expected absolute fixture directory')
app.setPath('userData', path.join(directory, 'profile'))
app.commandLine.appendSwitch('enable-precise-memory-info')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1280, height: 900, useContentSize: true,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false },
  })
  win.webContents.setFrameRate(60)
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !details.url.startsWith('file:') && !details.url.startsWith('data:') && !details.url.startsWith('devtools:') })
  })
  await win.loadFile(process.env.HBS_PERF_PAGE)
}).catch(error => { console.error(error); app.exit(1) })
