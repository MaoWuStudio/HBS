// SPDX-License-Identifier: MPL-2.0
import { cp } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildMcpExample } from '../mcp-only/build.mjs'

const source = import.meta.dirname
export async function buildChapterNotes(destination = path.resolve(source, '../../../build/examples/chapter-notes')) {
  await buildMcpExample(destination, source)
  await cp(path.join(source, 'ui'), path.join(destination, 'ui'), { recursive: true })
  return destination
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(await buildChapterNotes(process.argv[2] && path.resolve(process.argv[2])))
}
