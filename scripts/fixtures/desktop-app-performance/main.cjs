// SPDX-License-Identifier: MPL-2.0
const { app, ipcMain, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const root = process.env.HBS_FULL_APP_SOURCE;
const directory = process.env.HBS_FULL_APP_RUN;
if (!root || !directory) throw new Error('Isolated application source/run required');
const appRoot = process.env.HBS_FULL_APP_APP_ROOT;
if (!appRoot) throw new Error('Isolated application asset root required');
app.setAppPath(appRoot);
app.setPath('userData', path.join(directory, 'profile'));
fs.mkdirSync(app.getPath('userData'), { recursive: true });
// The explicit benchmark path stands in for the user's directory picker choice;
// registration, permission compilation and actual tool execution remain product-owned.
if (process.env.HBS_FULL_APP_WORKSPACE) dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [process.env.HBS_FULL_APP_WORKSPACE] });
const spans = [];
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => handle(channel, async (event, ...args) => {
  const start = performance.now();
  let synchronous;
  try { const result = listener(event, ...args); synchronous = performance.now() - start; return await result; }
  finally { const duration = performance.now() - start; spans.push({ kind: 'ipc', name: channel, start, duration, synchronous: synchronous ?? duration }); }
});
app.on('web-contents-created', (_, contents) => {
  const send = contents.send.bind(contents);
  contents.send = (channel, ...args) => {
    const value = args[0];
    spans.push({ kind: 'outbound', name: channel, type: value?.type, source: value?.source, start: performance.now() });
    return send(channel, ...args);
  };
});
const chunks = [], seen = new Set(), pending = [path.join(root, 'dist-electron/main.js')];
while (pending.length) {
  const filename = pending.shift(); if (seen.has(filename)) continue; seen.add(filename);
  const source = fs.readFileSync(filename, 'utf8'); chunks.push({ filename, source });
  for (const match of source.matchAll(/require\(["`'](\.\/[^"`']+\.js)["`']\)/g)) pending.push(path.resolve(path.dirname(filename), match[1]));
}
const exported = name => {
  const declaration = new RegExp(`Object\\.defineProperty\\(exports,\\s*["\x60']${name}["\x60']`);
  const chunk = chunks.find(value => declaration.test(value.source));
  if (!chunk) throw new Error(`Missing actual development export ${name}`);
  return require(chunk.filename)[name];
};
const initial = exported('loadConfig')();
const profiles = initial.agentProfiles.map(profile => ({ ...profile, apiProvider: 'deepseek', model: 'deepseek-chat', backendType: 'native_agent' }));
exported('updateConfig')({ activeMode: 'api', localePreference: 'zh-CN', agentProfiles: profiles,
  providers: { deepseek: { apiKey: 'local-isolated-fixture', baseUrl: process.env.HBS_FULL_APP_PROVIDER, defaultModel: 'deepseek-chat', modelAllowlist: ['deepseek-chat'], modelAllowlistMode: 'explicit' } },
  windowBehavior: { ...initial.windowBehavior, floatingDockEnabled: false, closeAction: 'quit', closeTipShown: true },
});
globalThis.__fullAppProbe = { spans, exported, reset() { spans.length = 0; }, directory };
require(path.join(root, 'dist-electron/main.js'));
