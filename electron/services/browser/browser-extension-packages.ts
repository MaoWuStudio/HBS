// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, generateKeyPair } from 'node:crypto'
import { promisify } from 'node:util'
import { readChromeArchiveEntries } from './browser-extension-archive.cjs'

const generateKeyPairAsync = promisify(generateKeyPair)


interface ManifestAction { default_state?: string; default_title?: string; default_popup?: string; default_icon?: string | Record<string, string> }
export interface ChromeExtensionManifest {
  name: string; version: string; manifest_version: number; key?: string; default_locale?: string
  permissions?: string[]; optional_permissions?: string[]; host_permissions?: string[]; optional_host_permissions?: string[]
  icons?: Record<string, string>; action?: ManifestAction
  options_page?: string; options_ui?: { page?: string }; [name: string]: unknown
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('扩展数据格式无效。')
  return value as Record<string, unknown>
}
export function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('扩展列表格式无效。')
  return value as string[]
}
export function extensionFile(root: string, filename: string): string {
  const resolved = path.resolve(root, filename), relative = path.relative(root, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || /[\x00-\x1f]/u.test(filename)) throw new Error('扩展文件路径无效。')
  return resolved
}
export function parseChromeManifest(value: unknown): ChromeExtensionManifest {
  const raw = object(value)
  if (typeof raw.name !== 'string' || !raw.name.trim() || typeof raw.version !== 'string' || !/^\d+(?:\.\d+){0,3}$/u.test(raw.version)
    || typeof raw.manifest_version !== 'number' || !Number.isSafeInteger(raw.manifest_version) || raw.manifest_version < 1) throw new Error('请选择包含有效 manifest.json 的 Chrome 扩展。')
  for (const key of ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions']) if (raw[key] !== undefined) strings(raw[key])
  if (raw.key !== undefined && typeof raw.key !== 'string') throw new Error('扩展公钥无效。')
  if (raw.theme || raw.app) throw new Error('浏览器主题或应用包无法作为扩展安装。')
  return raw as ChromeExtensionManifest
}
function decodeBomText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2)).replace(/^\uFEFF/u, '')
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2)).replace(/^\uFEFF/u, '')
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/u, '')
}
export async function readChromeManifest(root: string): Promise<ChromeExtensionManifest> { return parseChromeManifest(JSON.parse(decodeBomText(await fs.readFile(path.join(root, 'manifest.json'))))) }
export function chromeExtensionId(key: string): string {
  const bytes = Buffer.from(key, 'base64')
  if (!bytes.length) throw new Error('扩展公钥无效。')
  return [...createHash('sha256').update(bytes).digest('hex').slice(0, 32)].map(value => String.fromCharCode(97 + parseInt(value, 16))).join('')
}
export async function newExtensionKey(): Promise<string> {
  const { publicKey } = await generateKeyPairAsync('rsa', { modulusLength: 2048 })
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
}
export async function extensionPresentation(root: string, manifest: ChromeExtensionManifest) {
  let name = manifest.name
  const message = /^__MSG_(.+)__$/u.exec(name)
  if (message) for (const locale of ['zh_CN', manifest.default_locale, 'en']) {
    if (!locale || !/^[\w-]+$/u.test(locale)) continue
    try {
      const entries = object(JSON.parse(decodeBomText(await fs.readFile(path.join(root, '_locales', locale, 'messages.json')))))
      const key = Object.keys(entries).find(key => key.toLowerCase() === message[1].toLowerCase())
      if (key) { const text = object(entries[key]).message; if (typeof text === 'string') { name = text; break } }
    } catch { /* A missing locale falls back to the manifest's name. */ }
  }
  let icon: string | undefined
  const icons = manifest.icons ?? manifest.action?.default_icon
  const filename = typeof icons === 'string' ? icons : icons && (icons['48'] ?? icons['128'] ?? Object.values(icons)[0])
  if (typeof filename === 'string' && /\.(png|jpe?g|webp|gif)$/iu.test(filename)) {
    try { icon = `data:image/${path.extname(filename).slice(1).replace('jpg', 'jpeg')};base64,${(await fs.readFile(extensionFile(root, filename.replace(/^\/+/u, '')))).toString('base64')}` } catch { /* An absent icon uses the UI fallback. */ }
  }
  return { name, icon }
}
/** Packages are copied, never browser profiles or extension settings. Links are not followed. */
export async function copyChromeExtension(source: string, destination: string): Promise<void> {
  const stat = await fs.lstat(source)
  if (stat.isSymbolicLink()) throw new Error('扩展包不能包含符号链接。')
  if (stat.isDirectory()) {
    await fs.mkdir(destination, { recursive: true })
    for (const entry of await fs.readdir(source)) await copyChromeExtension(path.join(source, entry), path.join(destination, entry))
  } else if (stat.isFile()) await fs.copyFile(source, destination)
  else throw new Error('扩展包包含无法安装的文件。')
}
export async function unpackChromeArchive(filename: string, destination: string, options: { expectedDigest?: string; preview?: boolean } = {}) {
  const { entries, digest, crxKey } = await readChromeArchiveEntries(filename, options)
  const paths = new Map<string, { spelling: string; directory: boolean; explicit: boolean }>()
  for (const [name] of entries) {
    const directory = name.endsWith('/')
    const parts = (directory ? name.slice(0, -1) : name).split('/')
    let prefix = ''
    for (const [index, part] of parts.entries()) {
      if (!part || /[. ]$/u.test(part) || /[\x00-\x1f\\:<>"|?*]/u.test(part)
        || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu.test(part)) {
        throw new Error('扩展 ZIP 中包含无效路径。')
      }
      prefix = prefix ? `${prefix}/${part}` : part
      const explicit = index === parts.length - 1
      const isDir = !explicit || directory
      const key = prefix.toUpperCase()
      const existing = paths.get(key)
      if (existing && (existing.spelling !== prefix || existing.directory !== isDir || (explicit && existing.explicit))) {
        throw new Error('扩展 ZIP 中存在冲突路径。')
      }
      if (!existing || explicit) paths.set(key, { spelling: prefix, directory: isDir, explicit })
    }
  }
  const allManifests = entries.map(([name]) => name).filter(name => name === 'manifest.json' || name.endsWith('/manifest.json')).sort((a, b) => a.split('/').length - b.split('/').length)
  const manifests = allManifests.filter(name => name.split('/').length === allManifests[0]?.split('/').length)
  if (manifests.length !== 1) throw new Error('ZIP 中没有找到唯一的扩展 manifest.json。')
  for (const [name, bytes] of entries) {
    const target = extensionFile(destination, name)
    if (name.endsWith('/')) {
      if (!options.preview) await fs.mkdir(target, { recursive: true })
    } else if (bytes !== null) {
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, bytes, { flag: 'wx' })
    }
  }
  const directory = path.dirname(extensionFile(destination, manifests[0]))
  if (crxKey) {
    const manifest = await readChromeManifest(directory)
    if (manifest.key && chromeExtensionId(manifest.key) !== chromeExtensionId(crxKey)) throw new Error('CRX 签名与清单中的扩展身份不符。')
    await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ ...manifest, key: crxKey }))
  }
  return { directory, digest }
}

/** Only this invocation's newly created directory is eligible for cleanup. */
export async function withChromeExtensionStaging<T>(root: string, use: (staging: string) => Promise<T>): Promise<T> {
  const parent = path.join(root, 'staging')
  await fs.mkdir(parent, { recursive: true })
  const directory = await fs.mkdtemp(path.join(parent, 'package-'))
  try { return await use(directory) } finally { await fs.rm(directory, { recursive: true, force: true }) }
}
