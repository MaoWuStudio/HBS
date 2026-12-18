// SPDX-License-Identifier: MPL-2.0
import { buildMcpExample } from '../mcp-only/build.mjs'
import path from 'node:path'
console.log(await buildMcpExample(path.resolve('build/examples/character-service'), import.meta.dirname))
