// SPDX-License-Identifier: MPL-2.0
import { startVideoEngine } from '../packages/motion-and-mcp/src/mcp/server.ts'
startVideoEngine(process.env.PLUGIN_DATA ?? '')
