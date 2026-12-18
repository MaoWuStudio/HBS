// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fail, mediaName, object, parse, type Row, string, strings } from '../types.js'

export function referencedFiles(tables: Record<string, Row[]>) {
  const refs = new Set<string>()
  function add(value: unknown) {
    if (typeof value === 'string' && value) refs.add(mediaName(value))
  }
  for (const r of [...tables.actors, ...tables.accounts]) {
    add(r.avatar);
    add(r.banner)
  }
  for (const r of tables.devices) if (typeof r.wallpaper === 'string' && /^[a-f0-9]{64}\./u.test(r.wallpaper)) add(r.wallpaper)
  for (const r of tables.profile_history) if (r.field === 'avatar' || r.field === 'banner') {
    add(r.oldValue);
    add(r.newValue)
  }
  for (const r of tables.posts) for (const id of strings(parse(r.media))) add(id)
  for (const r of tables.messages) {
    const payload = object(parse(r.payload))
    add(payload.mediaId);
    add(payload.avatar)
  }
  for (const r of tables.media_access) add(r.mediaId)
  return refs
}
function verifyFile(name: string, bytes: Buffer) {
  const header = bytes.toString('latin1', 0, 12), ext = name.split('.')[1]
  const matches: Record<string, () => boolean> = {
    png: () => bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', jpg: () => bytes.subarray(0, 3).toString('hex') === 'ffd8ff',
    gif: () => /^GIF8[79]a/u.test(header), webp: () => header.startsWith('RIFF') && header.endsWith('WEBP'),
    svg: () => /^\s*(?:<\?xml[^?]*\?>\s*)?<svg(?:\s|>)/u.test(bytes.toString('utf8')),
    wav: () => header.startsWith('RIFF') && header.endsWith('WAVE'), mp3: () => header.startsWith('ID3') || bytes[0] === 255 && (bytes[1] & 224) === 224,
    ogg: () => header.startsWith('OggS'), mp4: () => header.slice(4, 8) === 'ftyp', webm: () => bytes.subarray(0, 4).toString('hex') === '1a45dfa3',
  }
  if (!matches[ext]?.() || createHash('sha256').update(bytes).digest('hex') !== name.split('.')[0]) fail('INVALID_MEDIA', '卡带媒体内容与文件标识不匹配。')
}
export function privateFile(dir: string, name: string) {
  const file = path.join(dir, mediaName(name))
  if (!existsSync(file) || !lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) fail('INVALID_MEDIA', '媒体文件不存在。')
  return file
}
export function installMedia(dir: string, refs: Set<string>, assets: Record<string, unknown>) {
  const files: { file: string; bytes: Buffer }[] = []
  for (const name of refs) {
    if (assets[name] === undefined) {
      verifyFile(name, readFileSync(privateFile(dir, name)));
      continue
    }
    const source = string(assets[name], 'media'), bytes = Buffer.from(source, 'base64')
    if (bytes.toString('base64') !== source) fail('INVALID_MEDIA', '卡带媒体编码无效。')
    verifyFile(name, bytes)
    const file = path.join(dir, name)
    if (existsSync(file)) verifyFile(name, readFileSync(privateFile(dir, name)))
    else files.push({ file, bytes })
  }
  for (const { file, bytes } of files) {
    const temporary = path.join(dir, '.import-' + randomUUID())
    try {
      writeFileSync(temporary, bytes, { flag: 'wx' })
      try { linkSync(temporary, file) } catch (error) {
        if (!existsSync(file)) throw error;
        verifyFile(path.basename(file), readFileSync(privateFile(dir, path.basename(file))))
      }
    } finally { if (existsSync(temporary)) unlinkSync(temporary) }
  }
}
