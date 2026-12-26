// SPDX-License-Identifier: MPL-2.0
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import electron, { type ElectronOptions } from 'vite-plugin-electron'
import path from 'path'
import { fileURLToPath } from 'node:url'
import { rendererManualChunk } from './src/shared/rendererChunkPolicy.mts'
import { resolveBuildMetadata } from './scripts/build/build-metadata.mts'
import { cleanPreviousElectronChunks, developmentChunkFileNames, developmentWatchIgnored } from './scripts/build/development-watch.mts'
import { windowsDevelopmentPort } from './scripts/build/development-port.mts'
import { pdfPreviewAssets } from './scripts/build/pdf-preview-assets.mts'

const repositoryRoot = fileURLToPath(new URL('.', import.meta.url))

type SelectedFrontend = 'default' | 'minimal'

const frontendModuleRoots: Readonly<Record<SelectedFrontend, string>> = Object.freeze({
  default: '/src/frontends/default/',
  minimal: '/src/frontends/minimal/',
})

/** Installed plugin implementations stay outside bundles; Main owns the shared browser device driver. */
function browserPluginBuildBoundaryPlugin(main = false): Plugin {
  return { name: 'hbs-optional-browser-plugin-boundary', apply: 'build', generateBundle() {
    const forbidden = [...this.getModuleIds()].filter((id) => /\/plugins\/(?:browser-control|browser|computer-use|terminal|diff|documents|office|shared)\//u.test(id.replace(/\\/gu, '/'))
      || !main && /\/node_modules\/(?:@playwright\/mcp|playwright|playwright-core|@xterm\/xterm|@xterm\/addon-fit)\//u.test(id.replace(/\\/gu, '/')))
    if (forbidden.length) this.error(`Installed plugin implementation entered the product bundle: ${forbidden.join(', ')}`)
  } }
}

function unselectedFrontendModules(
  moduleIds: Iterable<string>,
  selectedFrontend: SelectedFrontend,
): readonly string[] {
  const unselectedFrontend = selectedFrontend === 'default' ? 'minimal' : 'default'
  const unselectedRoot = frontendModuleRoots[unselectedFrontend]

  return [...moduleIds]
    .map((moduleId) => moduleId.replace(/\\/gu, '/'))
    .filter((moduleId) => moduleId.includes(unselectedRoot))
}

function singleFrontendBuildBoundaryPlugin(selectedFrontend: SelectedFrontend): Plugin {
  return {
    name: 'hbs-single-frontend-build-boundary',
    apply: 'build',
    generateBundle() {
      const moduleIds = [...this.getModuleIds()]
      const forbiddenModules = [...unselectedFrontendModules(moduleIds, selectedFrontend)]
      if (forbiddenModules.length > 0) {
        this.error(
          `${selectedFrontend} frontend build crossed its single-frontend boundary: ${forbiddenModules.join(', ')}`,
        )
      }
    },
  }
}

export default defineConfig(({ command, mode }) => {
  // npm replaces the launcher's console title while the development server runs.
  if (command === 'serve' && process.platform === 'win32' && process.env.HBS_DEV_LAUNCHER_TITLE) {
    process.title = process.env.HBS_DEV_LAUNCHER_TITLE
  }
  const selectedFrontend: SelectedFrontend = mode === 'frontend-minimal'
    ? 'minimal'
    : 'default'
  const selectedFrontendEntry = selectedFrontend === 'minimal'
    ? path.resolve(repositoryRoot, 'src/frontends/minimal/MinimalFrontendRoot.tsx')
    : path.resolve(repositoryRoot, 'src/frontends/default/DefaultFrontendRoot.tsx')
  const rendererOnlyBuild = process.env.HBS_RENDERER_ONLY_BUILD === '1'
  const devChunks = command === 'serve' ? { output: { chunkFileNames: developmentChunkFileNames } } : {}
  // Whichever entry finishes last can launch Electron. The plugin's default
  // --no-sandbox can trigger the NVIDIA overlay on Windows, even via reload().
  const startWindowsElectron: ElectronOptions['onstart'] = command === 'serve' && process.platform === 'win32'
    ? async ({ startup }) => { await startup(['.']) }
    : undefined
  const electronRunning = () => 'electronApp' in process && Boolean(process.electronApp)
  const buildMetadata = resolveBuildMetadata(repositoryRoot)
  const buildMetadataDefine = {
    __HBS_BUILD_DATE__: JSON.stringify(buildMetadata.buildDate),
    __HBS_BUILD_COMMIT__: JSON.stringify(buildMetadata.commit),
  }
  // App surfaces compile workspace sources together, independently of package dist freshness.
  const workspacePackageAliases = {
    '@hongbaoshu/ai': path.resolve(repositoryRoot, 'packages/ai/src/index.ts'),
    '@hongbaoshu/frontend-api': path.resolve(repositoryRoot, 'packages/frontend-api/src'),
    '@hongbaoshu/harness-core': path.resolve(repositoryRoot, 'packages/harness-core/src/index.ts'),
  }
  const mainExternals = ['electron', 'electron-updater', 'better-sqlite3', 'esbuild', 'sharp', 'web-tree-sitter', 'playwright-core', 'quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync']

  return {
    define: buildMetadataDefine,
    plugins: [
      react(),
      process.platform === 'win32' && windowsDevelopmentPort(),
      ...(selectedFrontend === 'default' ? [pdfPreviewAssets()] : []),
      singleFrontendBuildBoundaryPlugin(selectedFrontend),
      browserPluginBuildBoundaryPlugin(),
      !rendererOnlyBuild && command === 'serve' && cleanPreviousElectronChunks(repositoryRoot),
      ...(!rendererOnlyBuild ? [electron([
        {
          entry: {
            main: 'electron/main.ts',
            'programmatic-worker': 'electron/services/tools/programmatic/programmatic-worker.ts',
            'linux-command-worker': 'electron/services/tools/runtime-command/linux-command-worker.ts',
            'wal-checkpoint-worker': 'electron/services/persistence/database/wal-checkpoint-worker.ts',
            'session-compression-worker': 'electron/services/persistence/database/session-compression-worker.ts',
            'renderer-tool-result-worker': 'electron/services/persistence/renderer-tool-result-worker.ts',
            'agent-usage-worker': 'electron/services/persistence/agent-usage-worker.ts',
            'storage-summary-worker': 'electron/services/persistence/storage-summary-worker.ts',
            'workspace-traversal-worker': 'electron/services/tools/workspace-files/workspace-traversal-worker.ts',
            'bergamot-translation-worker': 'electron/services/browser/local-nmt/bergamot-translation-worker.ts',
          },
          onstart: startWindowsElectron,
          vite: {
            define: buildMetadataDefine,
            plugins: [browserPluginBuildBoundaryPlugin(true)],
            resolve: {
              alias: workspacePackageAliases,
            },
            build: {
              outDir: 'dist-electron',
              reportCompressedSize: command === 'build',
              rollupOptions: {
                ...devChunks,
                external: mainExternals,
              },
            },
          },
        },
        {
          // Keep Node-only SQLite workers out of Main chunks which also load Electron APIs.
          entry: {
            'session-state-worker': 'electron/services/persistence/session-state-worker.ts',
            'renderer-history-worker': 'electron/services/persistence/renderer-history-worker.ts',
            'session-image-preview-worker': 'electron/services/persistence/session-image-preview-worker.ts',
          },
          onstart(args) {
            if (!electronRunning()) return startWindowsElectron?.(args)
          },
          vite: {
            resolve: { alias: workspacePackageAliases },
            build: { outDir: 'dist-electron', rollupOptions: { ...devChunks, external: mainExternals } },
          },
        },
        {
          entry: { preload: 'electron/preload.ts', 'browser-extension-preload': 'electron/services/browser/browser-extension-preload.ts' },
          onstart(args) {
            if (startWindowsElectron && !electronRunning()) return startWindowsElectron(args)
            args.reload()
          },
          vite: {
            resolve: { alias: workspacePackageAliases },
            build: {
              outDir: 'dist-electron',
              rollupOptions: devChunks,
            },
          },
        },
        {
          entry: 'electron/preload-permission-confirmation.ts',
          onstart: startWindowsElectron,
          vite: {
            resolve: { alias: workspacePackageAliases },
            build: {
              outDir: 'dist-electron',
              rollupOptions: devChunks,
            },
          },
        },
      ])] : []),
    ],
    build: {
      manifest: true,
      rolldownOptions: {
        // Skip unused re-exports in packages that declare the barrel side-effect-free.
        ...(command === 'build' && { experimental: { lazyBarrel: true } }),
        // 授权确认窗口是 Main 管理的独立页面，与聊天界面不共享入口。
        input: {
          index: path.resolve(repositoryRoot, 'index.html'),
          permissionConfirmation: path.resolve(repositoryRoot, 'permission-confirmation.html'),
        },
        output: {
          manualChunks: rendererManualChunk,
        },
      },
    },
    server: {
      host: '127.0.0.1',
      warmup: {
        clientFiles: selectedFrontend === 'default'
          ? ['src/main.tsx', 'src/frontends/default/chat/PrototypeChat.tsx']
          : ['src/main.tsx'],
      },
      watch: {
        ignored: developmentWatchIgnored(repositoryRoot),
      },
    },
    resolve: {
      alias: {
        // The package's browser entry requires document; its default entry also
        // supports Workers. Use the same entity semantics in both render paths.
        'decode-named-character-reference': path.resolve(repositoryRoot, 'node_modules/decode-named-character-reference/index.js'),
        // Monaco vendors its sanitizer; npm overrides alone do not replace the executed copy.
        './dompurify/dompurify.js': path.resolve(repositoryRoot, 'node_modules/dompurify/dist/purify.es.mjs'),
        '@hbs-selected-frontend': selectedFrontendEntry,
        '@': path.resolve(repositoryRoot, 'src'),
        '@shared': path.resolve(repositoryRoot, 'shared'),
        ...workspacePackageAliases,
      },
      dedupe: ['react', 'react-dom'],
    },
  }
})
