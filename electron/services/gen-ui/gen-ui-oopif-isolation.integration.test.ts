// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { fixtureRawSources, hostLocationModule } from '../host/test-support/electron-fixture'

describe('Gen UI Electron OOPIF isolation smoke', () => {
  const execute = promisify(execFile)

  it('runs Gen UI cards in isolated Electron OOPIF processes with offline UI Kit, moveBefore keep-alive, air-gap guard, and infinite-loop fault isolation', async () => {
    const project = path.resolve('.')
    const parent = path.join(project, '.tmp/test-artifacts')
    const artifacts = path.join(parent, `gen-ui-smoke-${randomUUID()}`)
    const hostDirectory = path.join(artifacts, 'host')
    const userData = path.join(artifacts, 'user-data')
    const report = path.join(artifacts, 'report.json')
    await fs.promises.mkdir(hostDirectory, { recursive: true })
    await fs.promises.mkdir(userData, { recursive: true })

    try {
      await build({
        stdin: {
          contents: `
            import { contextBridge, ipcRenderer } from 'electron';
            import { GEN_UI_CHANNELS as C } from ${JSON.stringify(path.join(project, 'shared/chat/chatUiArtifactDelivery.ts'))};
            contextBridge.exposeInMainWorld('workbench', {
              genUiOpenDocument: (input) => ipcRenderer.invoke(C.openDocument, input),
              genUiReadState: (input) => ipcRenderer.invoke(C.readState, input),
              genUiWriteState: (input) => ipcRenderer.invoke(C.writeState, input),
            });
          `,
          resolveDir: project,
          loader: 'ts',
        },
        outfile: path.join(hostDirectory, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
      })

      await fs.promises.writeFile(
        path.join(hostDirectory, 'index.html'),
        `<!doctype html>
        <html>
        <body>
          <input id="composer-input" value="initial" />
          <button id="stop-btn" type="button" onclick="window.__stoppedClicks = (window.__stoppedClicks || 0) + 1">Stop</button>
          <div id="inline-slot"></div>
          <div id="panel-slot"></div>
          <div id="bad-slot"></div>
          <script>
            window.__loadEvents = 0;
            window.mountGoodCard = async (bundleDigest) => {
              const res = await window.workbench.genUiOpenDocument({ bundleDigest, entry: 'index.html' });
              if (!res.ok || !res.value.url) throw new Error('openDocument failed: ' + JSON.stringify(res));
              const host = document.createElement('div');
              host.id = 'good-host';
              const iframe = document.createElement('iframe');
              iframe.id = 'good-iframe';
              iframe.setAttribute('sandbox', 'allow-scripts');
              iframe.addEventListener('load', () => { window.__loadEvents += 1; });
              iframe.src = res.value.url;
              host.appendChild(iframe);
              document.getElementById('inline-slot').appendChild(host);
              window.addEventListener('message', (event) => {
                if (event.source === iframe.contentWindow && event.data && event.data.channel === 'hbs:gen-ui' && event.data.type === 'ui:ready') {
                  iframe.contentWindow.postMessage({
                    channel: 'hbs:gen-ui-init',
                    themePreset: 'dark',
                    language: 'zh-CN',
                    fontScale: 100,
                    tokens: { '--accent': '#10B981' },
                    uiState: { rate: 7.5 },
                  }, '*');
                }
              });
              return res.value.url;
            };
            window.moveGoodCard = (targetId) => {
              const host = document.getElementById('good-host');
              const dest = document.getElementById(targetId);
              const hasMoveBefore = 'moveBefore' in Element.prototype;
              if (hasMoveBefore) dest.moveBefore(host, null);
              else dest.insertBefore(host, null);
              return hasMoveBefore;
            };
            window.mountBadCard = async (bundleDigest) => {
              const res = await window.workbench.genUiOpenDocument({ bundleDigest, entry: 'index.html' });
              const iframe = document.createElement('iframe');
              iframe.id = 'bad-iframe';
              iframe.setAttribute('sandbox', 'allow-scripts');
              iframe.src = res.value.url;
              document.getElementById('bad-slot').appendChild(iframe);
              return res.value.url;
            };
          </script>
        </body>
        </html>`,
      )

      const simulatorTemplatePath = path.join(project, 'plugins/generative-ui/templates/simulator/index.html')
      const badHtmlPath = path.join(hostDirectory, 'bad-card.html')
      await fs.promises.writeFile(
        badHtmlPath,
        `<!doctype html><html><body><p id="bad-ready">ready</p><script>
        window.startHang = () => {
          setTimeout(() => { throw new Error('uncaught card error'); }, 0);
          setTimeout(() => { while (true) {} }, 15);
          return true;
        };
      </script></body></html>`,
      )

      const runner = `
        const fsSync = require('node:fs');
        process.on('uncaughtException', (err) => {
          fsSync.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ uncaught: String(err), stack: err?.stack }));
          process.exit(1);
        });
        (async () => {
        const assert = require('node:assert/strict');
        const fs = require('node:fs/promises');
        const path = require('node:path');
        const http = require('node:http');
        const { app, BrowserWindow, protocol } = require('electron');
        const userData = ${JSON.stringify(userData)};
        const report = ${JSON.stringify(report)};
        const hostDirectory = ${JSON.stringify(hostDirectory)};
        app.setPath('userData', userData);
        const { GEN_UI_RESOURCE_SCHEME } = require(${JSON.stringify(path.join(project, 'shared/chat/chatUiArtifactDelivery.ts'))});
        const { sealGenUiBundle } = require(${JSON.stringify(path.join(project, 'electron/services/gen-ui/gen-ui-bundle-store.ts'))});
        const { registerGenUiHandlers } = require(${JSON.stringify(path.join(project, 'electron/ipc/gen-ui/gen-ui-handler.ts'))});
        const { createHostPinnedAppLocation } = require(${hostLocationModule});
        protocol.registerSchemesAsPrivileged([
          { scheme: GEN_UI_RESOURCE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
        ]);

        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (check, label) => {
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            try {
              const val = await Promise.race([check(), sleep(300).then(() => false)]);
              if (val) return val;
            } catch {}
            await sleep(50);
          }
          throw new Error(label);
        };

        let win;
        let server;
        let stage = 'boot';
        const hits = [];
        const timeout = setTimeout(() => {
          fs.writeFile(report, JSON.stringify({ error: 'Gen UI smoke timed out', stage })).finally(() => app.exit(1));
        }, 28000);

        app.whenReady().then(async () => {
          stage = 'seal-bundles';
          const simulatorHtml = await fs.readFile(${JSON.stringify(simulatorTemplatePath)}, 'utf8');
          const badHtml = await fs.readFile(${JSON.stringify(badHtmlPath)}, 'utf8');
          const goodSealed = await sealGenUiBundle({ sessionId: 'smoke-session', entry: 'index.html', draftSlug: 'good-sim', files: { 'index.html': simulatorHtml } });
          const badSealed = await sealGenUiBundle({ sessionId: 'smoke-session', entry: 'index.html', draftSlug: 'bad-sim', files: { 'index.html': badHtml } });

          stage = 'http-probe-server';
          server = http.createServer((req, res) => { hits.push(req.url); res.end('exfil'); });
          await new Promise((r) => server.listen(0, '127.0.0.1', r));
          const networkUrl = 'http://127.0.0.1:' + server.address().port + '/';

          stage = 'window';
          const entry = path.join(hostDirectory, 'index.html');
          win = new BrowserWindow({
            show: false, width: 1000, height: 760,
            webPreferences: { preload: path.join(hostDirectory, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true },
          });
          registerGenUiHandlers(() => win, createHostPinnedAppLocation({ packagedEntryPath: entry }));
          await win.loadFile(entry);

          stage = 'mount-good';
          const goodUrl = await win.webContents.executeJavaScript('window.mountGoodCard(' + JSON.stringify(goodSealed.bundleDigest) + ')');
          const findFrame = (prefix) => win.webContents.mainFrame.frames.find((f) => f.url === prefix);
          await until(async () => {
            const f = findFrame(goodUrl);
            return f && await f.executeJavaScript("Boolean(window.hbsUi && document.querySelector('#chart svg') && document.getElementById('val-rate')?.textContent === '7.5%')");
          }, 'Good Gen UI card did not render SVG chart with restored uiState');

          const goodFrame = findFrame(goodUrl);
          const sandboxFacts = await goodFrame.executeJavaScript(\`(() => {
            let parentReadable = false;
            try { void parent.document.body; parentReadable = true; } catch {}
            window.__liveCounter = 42;
            return {
              origin: window.origin, parentReadable,
              hasPreload: typeof window.workbench !== 'undefined',
              theme: document.documentElement.dataset.hbsTheme,
              svgCount: document.querySelectorAll('#chart svg').length,
            };
          })()\`);
          assert.equal(sandboxFacts.origin, 'null');
          assert.equal(sandboxFacts.parentReadable, false);
          assert.equal(sandboxFacts.hasPreload, false);
          assert.equal(sandboxFacts.theme, 'dark');
          assert.equal(sandboxFacts.svgCount, 1);
          const observations = await goodFrame.executeJavaScript(\`(() => {
            const host = document.createElement('div');
            const config = values => ({ labels: ['0','1','9'], series: [{ name: 'A', values }] });
            window.hbsUi.renderBarChart(host, config([-3, 0, 4]));
            const bars = [...host.querySelectorAll('rect')].map(r => [Number(r.getAttribute('y')), Number(r.getAttribute('height'))]);
            window.hbsUi.renderLineChart(host, config([1, null, 3]));
            const gaps = [host.querySelectorAll('path').length,host.querySelectorAll('circle').length];
            window.hbsUi.renderLineChart(host, config([1, 0, 3]));
            const xs = [...host.querySelector('path').getAttribute('d').matchAll(/[ML] ([0-9.]+)/g)].map(m => Number(m[1]));
            return { bars, gaps, xs };
          })()\`);
          assert.equal(observations.bars[0][1] > 0, true);
          assert.equal(observations.bars[0][0], observations.bars[1][0]);
          assert.equal(observations.bars[2][0] < observations.bars[1][0], true);
          assert.deepEqual(observations.gaps, [0,2]);
          const [firstX, middleX, lastX] = observations.xs;
          assert.ok(Math.abs((middleX - firstX) / (lastX - firstX) - 1 / 9) < 0.001);

          stage = 'runtime-sdk';
          await win.webContents.executeJavaScript(\`window.addEventListener('message', e => {
            const target = document.getElementById('good-iframe').contentWindow;
            if (e.source !== target || e.origin !== 'null') return;
            if (e.data.type === 'runtime-preview:update') window.viewState = e.data.value;
            if (e.data.type === 'runtime-preview:reply') window.lastReply = e.data;
          })\`);
          await goodFrame.executeJavaScript(\`window.binding = window.hbsUi.runtime.register({
            title:'Orbit', step({frames}) { window.__liveCounter += frames; return window.__liveCounter },
            inspect() { return { counter:window.__liveCounter } }
          }); true\`);
          await until(() => win.webContents.executeJavaScript("window.viewState?.actions.includes('step')"), 'SDK did not announce step');
          await win.webContents.executeJavaScript(\`document.getElementById('good-iframe').contentWindow.postMessage({
            channel:'hbs:runtime-command',value:{id:'step-1',action:'step',args:{frames:2}}
          }, '*')\`);
          await until(() => win.webContents.executeJavaScript("window.lastReply?.value === 44"), 'step result did not round trip');
          await goodFrame.executeJavaScript("window.binding.close(); window.__liveCounter=42");

          stage = 'airgap-network-and-navigation';
          const fetchBlocked = await goodFrame.executeJavaScript('fetch(' + JSON.stringify(networkUrl + 'exfil') + ').then(() => false, () => true)');
          assert.equal(fetchBlocked, true);
          await goodFrame.executeJavaScript('window.location.href = ' + JSON.stringify(networkUrl + 'escape')).catch(() => {});
          await sleep(100);
          assert.equal(findFrame(goodUrl)?.url, goodUrl);
          assert.equal(hits.length, 0);

          stage = 'move-before-keepalive';
          const hasMoveBefore = await win.webContents.executeJavaScript("window.moveGoodCard('panel-slot')");
          const backMoveBefore = await win.webContents.executeJavaScript("window.moveGoodCard('inline-slot')");
          const loadEvents = await win.webContents.executeJavaScript('window.__loadEvents');
          const preservedCounter = await findFrame(goodUrl).executeJavaScript('window.__liveCounter');
          assert.equal(hasMoveBefore, true);
          assert.equal(backMoveBefore, true);
          assert.equal(loadEvents, 1);
          assert.equal(preservedCounter, 42);

          stage = 'fault-isolation';
          const badUrl = await win.webContents.executeJavaScript('window.mountBadCard(' + JSON.stringify(badSealed.bundleDigest) + ')');
          await until(async () => {
            const bf = findFrame(badUrl);
            return bf && await bf.executeJavaScript("document.getElementById('bad-ready')?.textContent === 'ready'");
          }, 'Bad card did not mount');
          const badFrame = findFrame(badUrl);
          const mainPid = win.webContents.mainFrame.processId;
          const goodPid = findFrame(goodUrl).processId;
          const badPid = badFrame.processId;
          assert.notEqual(badPid, mainPid, 'Sandboxed Gen UI frame must run in a separate OS process from Main Renderer');
          assert.notEqual(badPid, goodPid, 'Separate Gen UI cards with distinct host tokens must run in separate OS processes');

          await badFrame.executeJavaScript('window.startHang()');
          await sleep(120);

          const parentResponsive = await Promise.race([
            win.webContents.executeJavaScript("(() => { const inp = document.getElementById('composer-input'); inp.value = 'still-responsive'; document.getElementById('stop-btn').click(); return { value: inp.value, clicks: window.__stoppedClicks }; })()"),
            sleep(1500).then(() => null),
          ]);
          assert.deepEqual(parentResponsive, { value: 'still-responsive', clicks: 1 });

          const goodStillAlive = await Promise.race([
            findFrame(goodUrl).executeJavaScript('window.__liveCounter + 1'),
            sleep(1500).then(() => null),
          ]);
          assert.equal(goodStillAlive, 43);

          await fs.writeFile(report, JSON.stringify({
            ok: true, sandboxFacts, hasMoveBefore, loadEvents, preservedCounter,
            processIsolatedFromParent: badPid !== mainPid,
            processIsolatedBetweenCards: badPid !== goodPid,
            parentResponsive, goodStillAlive, networkHits: hits.length,
          }));
        }).then(() => {
          clearTimeout(timeout); win?.destroy(); server?.close(); app.exit(0);
        }).catch(async (error) => {
          clearTimeout(timeout);
          await fs.writeFile(report, JSON.stringify({ error: String(error), stack: error?.stack, stage }));
          win?.destroy(); server?.close(); app.exit(1);
        });
        })();
      `

      await build({
        stdin: { contents: runner, resolveDir: project, loader: 'ts' },
        outfile: path.join(hostDirectory, 'main.cjs'),
        bundle: true, platform: 'node', format: 'cjs',
        external: ['electron', 'better-sqlite3', 'playwright-core'],
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [fixtureRawSources],
      })

      const environment: NodeJS.ProcessEnv = { ...process.env, ELECTRON_ENABLE_LOGGING: '1' }
      delete environment.ELECTRON_RUN_AS_NODE
      let failure: unknown
      try {
        await execute(process.execPath, [path.join(hostDirectory, 'main.cjs')], {
          env: environment, cwd: hostDirectory, windowsHide: true, timeout: 35_000,
        })
      } catch (error) {
        const details = error as { code?: unknown; stdout?: string; stderr?: string; message?: string }
        failure = new Error(
          `code=${String(details.code)} stdout=${details.stdout ?? ''} stderr=${details.stderr ?? ''} msg=${details.message ?? ''}`,
        )
      }
      const reportExists = await fs.promises.stat(report).then(() => true, () => false)
      if (!reportExists && failure) throw failure
      const result = JSON.parse(await fs.promises.readFile(report, 'utf8')) as Record<string, unknown>
      expect(result, failure ? String(failure) : undefined).toMatchObject({
        ok: true,
        sandboxFacts: { origin: 'null', parentReadable: false, hasPreload: false, theme: 'dark', svgCount: 1 },
        hasMoveBefore: true, loadEvents: 1, preservedCounter: 42,
        processIsolatedFromParent: true, processIsolatedBetweenCards: true,
        parentResponsive: { value: 'still-responsive', clicks: 1 },
        goodStillAlive: 43, networkHits: 0,
      })
    } finally {
      if (path.dirname(artifacts) === parent) {
        await fs.promises.rm(artifacts, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
