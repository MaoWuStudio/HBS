// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { normalizeGenUiRelativePath } from '@shared/chat/chatUiArtifactDelivery'
import { GEN_UI_KIT_CSS_PATH, GEN_UI_KIT_JS_PATH } from '@shared/gen-ui/genUiKitAssets'

const ALLOWED_VENDOR_ROOT_PACKAGES = ['react', 'react-dom', 'scheduler', 'lucide-react'] as const
const SOURCE_CODE_EXTENSIONS = new Set(['.tsx', '.jsx', '.ts'])
const LOCAL_JSX_SCRIPT_TAG_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+\.(?:tsx|jsx|ts))["'][^>]*>\s*<\/script>/giu
const EXTERNAL_URL_SCHEME_RE = /^(?:https?:|data:|ws:|wss:)/iu
const NODE_OR_FILE_SCHEME_RE = /^(?:node:|file:)/iu
const UNRESOLVED_SPEC_RE = /^Could not resolve ["']([^"']+)["']/u

let cachedHostNodeModulesDir: string | null = null
let cachedEsbuild: typeof import('esbuild') | null = null

function normalizeComparePath(targetPath: string): string {
  const resolved = path.resolve(targetPath).replace(/[\\/]+$/gu, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isWithinCanonicalRoot(rootCanonical: string, candidateCanonical: string): boolean {
  const rootNorm = normalizeComparePath(rootCanonical)
  const candNorm = normalizeComparePath(candidateCanonical)
  if (rootNorm === candNorm) return true
  const rel = path.relative(rootNorm, candNorm)
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function resolveHostNodeModulesDir(): string {
  if (cachedHostNodeModulesDir && fs.existsSync(cachedHostNodeModulesDir)) {
    return cachedHostNodeModulesDir
  }
  const unpackedAsarRoot = typeof process.resourcesPath === 'string' && process.resourcesPath
    ? path.join(process.resourcesPath, 'app.asar.unpacked')
    : ''
  const candidates = [
    unpackedAsarRoot,
    process.cwd(),
    path.resolve(__dirname, '../..'),
    path.resolve(__dirname, '../../..'),
    path.resolve(__dirname, '../../../..'),
    typeof process.resourcesPath === 'string' && process.resourcesPath
      ? path.join(process.resourcesPath, 'app.asar')
      : '',
  ].filter(Boolean)

  for (const root of candidates) {
    const reactPkg = path.join(root, 'node_modules', 'react', 'package.json')
    if (fs.existsSync(reactPkg)) {
      cachedHostNodeModulesDir = path.join(root, 'node_modules')
      return cachedHostNodeModulesDir
    }
  }
  throw new Error('gen_ui_compiler_runtime_unavailable: Local react runtime modules were not found.')
}

function loadEsbuild(): typeof import('esbuild') {
  if (cachedEsbuild) return cachedEsbuild
  const nodeModulesDir = resolveHostNodeModulesDir()
  const esbuildPkgJson = path.join(nodeModulesDir, 'esbuild', 'package.json')
  const hostPkgJson = path.join(path.dirname(nodeModulesDir), 'package.json')
  const anchorPath = fs.existsSync(esbuildPkgJson)
    ? esbuildPkgJson
    : fs.existsSync(hostPkgJson)
      ? hostPkgJson
      : __filename
  const runtimeRequire = createRequire(anchorPath)
  try {
    cachedEsbuild = runtimeRequire('esbuild') as typeof import('esbuild')
    return cachedEsbuild
  } catch {
    throw new Error(
      'gen_ui_compiler_unavailable: Offline JSX/TSX bundler (esbuild) is unavailable in this environment; publish prebuilt HTML/JS or run with build dependencies present.',
    )
  }
}

function buildAllowedVendorAlias(canonicalHostNodeModules: string): Record<string, string> {
  const lucideEsm = path.join(canonicalHostNodeModules, 'lucide-react', 'dist', 'esm', 'lucide-react.mjs')
  const lucideCjs = path.join(canonicalHostNodeModules, 'lucide-react', 'dist', 'cjs', 'lucide-react.js')
  return {
    react: path.join(canonicalHostNodeModules, 'react', 'index.js'),
    'react/jsx-runtime': path.join(canonicalHostNodeModules, 'react', 'jsx-runtime.js'),
    'react/jsx-dev-runtime': path.join(canonicalHostNodeModules, 'react', 'jsx-dev-runtime.js'),
    'react-dom': path.join(canonicalHostNodeModules, 'react-dom', 'index.js'),
    'react-dom/client': path.join(canonicalHostNodeModules, 'react-dom', 'client.js'),
    'lucide-react': fs.existsSync(lucideEsm) ? lucideEsm : lucideCjs,
  }
}

function classifyResolutionErrorText(
  spec: string,
  importerDir: string,
  canonicalDraftRoot: string,
): string {
  const trimmed = spec.trim()
  if (EXTERNAL_URL_SCHEME_RE.test(trimmed) || trimmed.startsWith('//')) {
    return `gen_ui_external_network_resource_forbidden: External URL "${trimmed}" is forbidden in offline Interactive Views.`
  }
  if (NODE_OR_FILE_SCHEME_RE.test(trimmed)) {
    return `gen_ui_package_not_allowed: Builtin or file URL "${trimmed}" is forbidden in the offline Interactive View sandbox.`
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    const resolvedTarget = path.resolve(importerDir, trimmed)
    if (!isWithinCanonicalRoot(canonicalDraftRoot, resolvedTarget)) {
      return `gen_ui_import_outside_draft_forbidden: Relative import "${trimmed}" escapes the isolated session UI draft directory.`
    }
    return `gen_ui_module_not_found: Cannot find "${trimmed}" inside the session UI draft directory.`
  }
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/u.test(trimmed)) {
    return `gen_ui_import_outside_draft_forbidden: Absolute path "${trimmed}" is forbidden; use relative paths inside the draft directory.`
  }
  return `gen_ui_package_not_allowed: Package "${trimmed}" is not allowed in the offline Interactive View sandbox. Allowed packages: react, react-dom/client, lucide-react, or relative files (./...) within the draft directory.`
}

function formatEsbuildDiagnostics(
  entryRelPath: string,
  canonicalDraftRoot: string,
  error: unknown,
): string {
  const messages = (error as { errors?: readonly import('esbuild').Message[] } | null)?.errors
  if (!Array.isArray(messages) || messages.length === 0) {
    const fallback = error instanceof Error ? error.message : String(error)
    return `gen_ui_compile_failed: Failed to compile "${entryRelPath}": ${fallback}`
  }

  const formatted = messages.slice(0, 8).map((msg) => {
    const loc = msg.location
    const locFullFile = loc?.file ? path.resolve(canonicalDraftRoot, loc.file) : ''
    const nodeModulesMatch = loc?.file?.replaceAll('\\', '/').match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/u)
    if (
      nodeModulesMatch
      && !(ALLOWED_VENDOR_ROOT_PACKAGES as readonly string[]).includes(nodeModulesMatch[1]!)
    ) {
      return `- gen_ui_package_not_allowed: Package "${nodeModulesMatch[1]}" is not allowed in the offline Interactive View sandbox.`
    }

    if (
      locFullFile
      && loc?.file !== '__hbs_gen_ui_bootstrap__.tsx'
      && !loc?.file?.startsWith('<')
      && !isWithinCanonicalRoot(canonicalDraftRoot, locFullFile)
    ) {
      return `- gen_ui_import_outside_draft_forbidden: Module escapes the isolated session UI draft directory.`
    }

    const unresolved = msg.text.match(UNRESOLVED_SPEC_RE)
    const detailText = unresolved
      ? classifyResolutionErrorText(
          unresolved[1]!,
          locFullFile ? path.dirname(locFullFile) : canonicalDraftRoot,
          canonicalDraftRoot,
        )
      : msg.text

    if (!loc) return `- ${detailText}`
    const cleanFile = loc.file.replaceAll('\\', '/')
    const pointer = loc.lineText
      ? `\n    ${loc.line} | ${loc.lineText}\n    ${' '.repeat(String(loc.line).length)} | ${' '.repeat(Math.max(0, loc.column))}^`
      : ''
    return `- ${cleanFile}:${loc.line}:${loc.column + 1}: ${detailText}${pointer}`
  })

  return `gen_ui_compile_failed: Failed to compile "${entryRelPath}":\n${formatted.join('\n')}`
}

function verifyBundledInputsWithinSandbox(input: {
  metafileInputs: Readonly<Record<string, unknown>>
  canonicalDraftRoot: string
  canonicalHostNodeModules: string
  bundledCssRelPaths: Set<string>
}): void {
  const allowedVendorDirs = ALLOWED_VENDOR_ROOT_PACKAGES
    .map((pkg) => path.join(input.canonicalHostNodeModules, pkg))
    .filter((dir) => fs.existsSync(dir))
    .map((dir) => fs.realpathSync.native(dir))

  for (const rawInputPath of Object.keys(input.metafileInputs)) {
    if (
      rawInputPath === '__hbs_gen_ui_bootstrap__.tsx'
      || rawInputPath.endsWith('/__hbs_gen_ui_bootstrap__.tsx')
      || rawInputPath.endsWith('\\__hbs_gen_ui_bootstrap__.tsx')
      || rawInputPath.startsWith('<')
    ) {
      continue
    }
    const candidatePath = path.resolve(input.canonicalDraftRoot, rawInputPath)
    if (!fs.existsSync(candidatePath)) {
      throw new Error(`gen_ui_module_not_found: Bundled input "${rawInputPath}" could not be verified on disk.`)
    }
    const lstat = fs.lstatSync(candidatePath)
    if (lstat.isSymbolicLink()) {
      throw new Error(`gen_ui_symlink_forbidden: Symlinked module "${rawInputPath}" is forbidden.`)
    }
    const canonicalInput = fs.realpathSync.native(candidatePath)

    if (isWithinCanonicalRoot(input.canonicalDraftRoot, canonicalInput)) {
      if (canonicalInput.toLowerCase().endsWith('.css')) {
        const relPosix = path.relative(input.canonicalDraftRoot, canonicalInput).replaceAll('\\', '/')
        const norm = normalizeGenUiRelativePath(relPosix)
        if (norm) input.bundledCssRelPaths.add(norm)
      }
      continue
    }

    if (allowedVendorDirs.some((vendorDir) => isWithinCanonicalRoot(vendorDir, canonicalInput))) {
      continue
    }

    if (isWithinCanonicalRoot(input.canonicalHostNodeModules, canonicalInput)) {
      const relVendor = path.relative(input.canonicalHostNodeModules, canonicalInput).replaceAll('\\', '/')
      const pkgName = relVendor.startsWith('@')
        ? relVendor.split('/').slice(0, 2).join('/')
        : relVendor.split('/')[0]
      throw new Error(
        `gen_ui_package_not_allowed: Package "${pkgName}" is not allowed in the offline Interactive View sandbox. Allowed packages: react, react-dom/client, lucide-react.`,
      )
    }

    throw new Error(
      `gen_ui_import_outside_draft_forbidden: Module "${rawInputPath}" escapes the isolated session UI draft directory.`,
    )
  }
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function runSandboxedEsbuild(input: {
  canonicalDraftRoot: string
  virtualEntrySource: string
  entryLabel: string
  outBaseName: string
}): { jsBytes: Buffer; cssBytes: Buffer | null; bundledCssRelPaths: Set<string> } {
  const esbuild = loadEsbuild()
  const hostNodeModulesDir = resolveHostNodeModulesDir()
  const canonicalHostNodeModules = fs.realpathSync.native(hostNodeModulesDir)
  const bundledCssRelPaths = new Set<string>()

  let result: import('esbuild').BuildResult<{ write: false; metafile: true }>
  try {
    result = esbuild.buildSync({
      stdin: {
        contents: input.virtualEntrySource,
        loader: 'tsx',
        resolveDir: input.canonicalDraftRoot,
        sourcefile: '__hbs_gen_ui_bootstrap__.tsx',
      },
      absWorkingDir: input.canonicalDraftRoot,
      outdir: input.canonicalDraftRoot,
      entryNames: input.outBaseName,
      bundle: true,
      write: false,
      metafile: true,
      platform: 'browser',
      format: 'iife',
      target: ['es2022'],
      jsx: 'automatic',
      charset: 'utf8',
      minify: true,
      legalComments: 'none',
      sourcemap: false,
      logLevel: 'silent',
      tsconfigRaw: '{}',
      alias: buildAllowedVendorAlias(canonicalHostNodeModules),
      define: {
        'process.env.NODE_ENV': '"production"',
      },
    })
  } catch (error) {
    throw new Error(formatEsbuildDiagnostics(input.entryLabel, input.canonicalDraftRoot, error))
  }

  verifyBundledInputsWithinSandbox({
    metafileInputs: result.metafile.inputs,
    canonicalDraftRoot: input.canonicalDraftRoot,
    canonicalHostNodeModules,
    bundledCssRelPaths,
  })

  let jsBytes: Buffer | null = null
  let cssBytes: Buffer | null = null
  for (const outFile of result.outputFiles) {
    const base = path.basename(outFile.path).toLowerCase()
    if (base === `${input.outBaseName.toLowerCase()}.js`) {
      jsBytes = Buffer.from(outFile.contents)
    } else if (base === `${input.outBaseName.toLowerCase()}.css`) {
      cssBytes = Buffer.from(outFile.contents)
    }
  }
  if (!jsBytes) {
    throw new Error(`gen_ui_compile_failed: Bundler produced no JavaScript output for "${input.entryLabel}".`)
  }
  return { jsBytes, cssBytes, bundledCssRelPaths }
}

function buildComponentBootstrapSource(normalizedEntry: string): string {
  const importSpec = `./${normalizedEntry}`
  return [
    `import * as __HbsEntryModule from ${JSON.stringify(importSpec)};`,
    `import { createElement as __hbsCreateElement } from 'react';`,
    `import { createRoot as __hbsCreateRoot } from 'react-dom/client';`,
    `const __hbsRootEl = document.getElementById('root');`,
    `if (__hbsRootEl) {`,
    `  const __hbsAlreadyMounted = Object.keys(__hbsRootEl).some((k) => k.startsWith('__reactContainer$') || k.startsWith('_reactRootContainer')) || __hbsRootEl.childNodes.length > 0;`,
    `  const __HbsDefaultExport = (__HbsEntryModule as { default?: unknown }).default;`,
    `  if (!__hbsAlreadyMounted && __HbsDefaultExport !== undefined && __HbsDefaultExport !== null) {`,
    `    const __hbsElement = typeof __HbsDefaultExport === 'function'`,
    `      ? __hbsCreateElement(__HbsDefaultExport as () => null)`,
    `      : (__HbsDefaultExport as ReturnType<typeof __hbsCreateElement>);`,
    `    __hbsCreateRoot(__hbsRootEl).render(__hbsElement);`,
    `  }`,
    `}`,
    `if (typeof requestAnimationFrame === 'function') {`,
    `  requestAnimationFrame(() => {`,
    `    const bridge = (window as unknown as { hbsUi?: { reportHeight?: () => void } }).hbsUi;`,
    `    bridge?.reportHeight?.();`,
    `  });`,
    `}`,
  ].join('\n')
}

export function inferDefaultGenUiEntry(collected: ReadonlyMap<string, Buffer>): string {
  if (collected.has('index.html')) return 'index.html'
  if (collected.has('index.htm')) return 'index.htm'
  const preferredComponentNames = [
    'preview.tsx',
    'preview.jsx',
    'index.tsx',
    'index.jsx',
    'App.tsx',
    'App.jsx',
    'app.tsx',
    'app.jsx',
  ]
  for (const candidate of preferredComponentNames) {
    if (collected.has(candidate)) return candidate
  }
  const componentFiles = [...collected.keys()].filter((relPath) => /\.(?:tsx|jsx)$/iu.test(relPath))
  if (componentFiles.length === 1) {
    return componentFiles[0]!
  }
  return 'index.html'
}

export function compileGenUiIfNeeded(input: {
  canonicalDraftRoot: string
  normalizedEntry: string
  title?: string
  collected: Map<string, Buffer>
}): { sealedEntry: string } {
  const entryExt = path.posix.extname(input.normalizedEntry).toLowerCase()

  if (entryExt === '.tsx' || entryExt === '.jsx') {
    const { jsBytes, cssBytes, bundledCssRelPaths } = runSandboxedEsbuild({
      canonicalDraftRoot: input.canonicalDraftRoot,
      virtualEntrySource: buildComponentBootstrapSource(input.normalizedEntry),
      entryLabel: input.normalizedEntry,
      outBaseName: 'bundle.gen',
    })

    // Preserve any standalone .css files in the draft that were not explicitly imported by JS/TSX.
    const extraCssLinks = [...input.collected.keys()]
      .filter((relPath) => relPath.toLowerCase().endsWith('.css') && !bundledCssRelPaths.has(relPath))
      .sort((a, b) => a.localeCompare(b))
      .map((relPath) => `<link rel="stylesheet" href="./${relPath}">`)

    for (const relPath of [...input.collected.keys()]) {
      const ext = path.posix.extname(relPath).toLowerCase()
      if (SOURCE_CODE_EXTENSIONS.has(ext) || bundledCssRelPaths.has(relPath)) {
        input.collected.delete(relPath)
      }
    }

    input.collected.set('bundle.gen.js', jsBytes)
    if (cssBytes && cssBytes.byteLength > 0) {
      input.collected.set('bundle.gen.css', cssBytes)
    }

    const pageTitle = escapeHtmlText(input.title?.trim() || 'Interactive View')
    const styleTags = [
      `<link rel="stylesheet" href="${GEN_UI_KIT_CSS_PATH}">`,
      ...extraCssLinks,
      ...(cssBytes && cssBytes.byteLength > 0 ? ['<link rel="stylesheet" href="./bundle.gen.css">'] : []),
    ].join('\n  ')

    const html = [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head>',
      '  <meta charset="utf-8">',
      '  <meta name="viewport" content="width=device-width, initial-scale=1">',
      `  <title>${pageTitle}</title>`,
      `  ${styleTags}`,
      `  <script src="${GEN_UI_KIT_JS_PATH}"></script>`,
      '</head>',
      '<body data-hbs-react-entry="true">',
      '  <div id="root"></div>',
      '  <script src="./bundle.gen.js"></script>',
      '</body>',
      '</html>',
      '',
    ].join('\n')

    input.collected.set('index.html', Buffer.from(html, 'utf8'))
    return { sealedEntry: 'index.html' }
  }

  // HTML entry mode: keep pure static HTML zero-overhead, or compile local .tsx/.jsx/.ts <script> tags if present.
  const htmlBytes = input.collected.get(input.normalizedEntry)
  if (!htmlBytes) return { sealedEntry: input.normalizedEntry }
  const rawHtml = htmlBytes.toString('utf8')
  const matches = [...rawHtml.matchAll(LOCAL_JSX_SCRIPT_TAG_RE)]
  if (matches.length === 0) {
    return { sealedEntry: input.normalizedEntry }
  }

  const htmlDirPosix = path.posix.dirname(input.normalizedEntry)
  let rewrittenHtml = rawHtml
  const injectedCssTags: string[] = []
  const allBundledCss = new Set<string>()

  matches.forEach((match, idx) => {
    const rawSrc = match[1]!
    const candidatePosix = htmlDirPosix === '.'
      ? rawSrc.replace(/^\.\//u, '')
      : path.posix.join(htmlDirPosix, rawSrc)
    const scriptRel = normalizeGenUiRelativePath(candidatePosix)
    if (!scriptRel || !input.collected.has(scriptRel)) {
      throw new Error(`gen_ui_module_not_found: Script "${rawSrc}" referenced by "${input.normalizedEntry}" was not found.`)
    }
    const outBaseName = `script-${idx + 1}.gen`
    const { jsBytes, cssBytes, bundledCssRelPaths } = runSandboxedEsbuild({
      canonicalDraftRoot: input.canonicalDraftRoot,
      virtualEntrySource: `import ${JSON.stringify(`./${scriptRel}`)};`,
      entryLabel: scriptRel,
      outBaseName,
    })
    for (const cssRel of bundledCssRelPaths) allBundledCss.add(cssRel)
    const outJsRel = htmlDirPosix === '.' ? `${outBaseName}.js` : `${htmlDirPosix}/${outBaseName}.js`
    input.collected.set(outJsRel, jsBytes)
    if (cssBytes && cssBytes.byteLength > 0) {
      const outCssRel = htmlDirPosix === '.' ? `${outBaseName}.css` : `${htmlDirPosix}/${outBaseName}.css`
      input.collected.set(outCssRel, cssBytes)
      injectedCssTags.push(`<link rel="stylesheet" href="./${outBaseName}.css">`)
    }
    rewrittenHtml = rewrittenHtml.replace(match[0], `<script src="./${outBaseName}.js"></script>`)
  })

  for (const relPath of [...input.collected.keys()]) {
    const ext = path.posix.extname(relPath).toLowerCase()
    if (SOURCE_CODE_EXTENSIONS.has(ext) || allBundledCss.has(relPath)) {
      input.collected.delete(relPath)
    }
  }

  if (injectedCssTags.length > 0) {
    const cssBlock = injectedCssTags.join('\n')
    rewrittenHtml = /<\/head>/iu.test(rewrittenHtml)
      ? rewrittenHtml.replace(/<\/head>/iu, `${cssBlock}\n</head>`)
      : `${cssBlock}\n${rewrittenHtml}`
  }

  input.collected.set(input.normalizedEntry, Buffer.from(rewrittenHtml, 'utf8'))
  return { sealedEntry: input.normalizedEntry }
}
