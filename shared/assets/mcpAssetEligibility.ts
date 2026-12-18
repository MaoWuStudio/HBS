// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset } from './assetContracts'
import { assessMcpServerAssetEligibility } from './mcpStdioLaunch'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

/** Projection only. Main still resolves the transport, source and execution authority. */
export function assessMcpAssetEligibility(asset: McpServerAsset):
  | Readonly<{ runnable: true }>
  | Readonly<{ runnable: false; reasonCode: string }> {
  if (!asset.enabled) return { runnable: false, reasonCode: 'mcp_asset_disabled' }
  if (asset.transport !== 'http') return assessMcpServerAssetEligibility(asset)
  const address = asset.url ?? asset.metadata?.url
  try {
    if (typeof address !== 'string' || !address.trim()) throw new Error('missing URL')
    const url = parseRuntimeUrl(address)
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname || url.username || url.password || url.hash) throw new Error('unsupported URL')
    return { runnable: true }
  } catch {
    return { runnable: false, reasonCode: 'mcp_http_url_invalid' }
  }
}
