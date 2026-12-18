// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset, McpStdioLaunchContract } from './assetContracts'

export type RunnableMcpStdioLaunchContract =
  | (Extract<McpStdioLaunchContract, { kind: 'node-script' | 'native-executable' }> & { runtimeId: string })
  | { kind: 'external-command'; runtimeId?: string }

export type McpStdioLaunchAssessment =
  | Readonly<{
      runnable: true
      contract: RunnableMcpStdioLaunchContract
    }>
  | Readonly<{
      runnable: false
      reasonCode:
        | 'mcp_launch_contract_migration_required'
        | 'mcp_native_executable_trust_required'
        | 'mcp_node_runtime_trust_required'
        | 'mcp_launch_kind_unsupported'
        | 'mcp_launch_contract_invalid'
    }>

export type McpServerAssetEligibilityAssessment =
  | Readonly<{
      runnable: true
      contract: RunnableMcpStdioLaunchContract
      runtimeId: string
      scriptArgument?: string
    }>
  | Readonly<{
      runnable: false
      reasonCode:
        | 'mcp_asset_disabled'
        | 'mcp_transport_unsupported'
        | 'mcp_executable_absolute_path_required'
        | 'mcp_runtime_id_invalid'
        | 'mcp_node_runtime_trust_required'
        | 'mcp_node_script_argument_required'
        | 'mcp_node_startup_options_unsupported'
        | 'mcp_node_script_extension_unsupported'
        | 'mcp_launch_contract_migration_required'
        | 'mcp_native_executable_trust_required'
        | 'mcp_launch_kind_unsupported'
        | 'mcp_launch_contract_invalid'
    }>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]) {
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  const sortedExpected = [...expected].sort()
  return keys.length === sortedExpected.length
    && keys.every((key, index) => key === sortedExpected[index])
}

const VALUE_TAKING_NODE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
  '--input-type',
  '--title',
  '--redirect-warnings',
  '--diagnostic-dir',
  '--icu-data-dir',
  '--openssl-config',
  '--tls-cipher-list',
  '--inspect-port',
])

const DISALLOWED_NODE_EVAL_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-i',
  '--interactive',
])

export function findMcpNodeScriptArgument(
  args: readonly string[] | undefined,
  startIndex = 0,
):
  | Readonly<{ ok: true; index: number; scriptArgument: string }>
  | Readonly<{ ok: false; reasonCode: 'mcp_node_script_argument_required' | 'mcp_node_startup_options_unsupported' }> {
  if (!args || args.length <= startIndex) {
    return { ok: false, reasonCode: 'mcp_node_script_argument_required' }
  }
  for (let index = startIndex; index < args.length; index++) {
    const arg = args[index]
    if (!arg) {
      return { ok: false, reasonCode: 'mcp_node_script_argument_required' }
    }
    if (arg === '--') {
      const next = args[index + 1]
      if (!next) return { ok: false, reasonCode: 'mcp_node_startup_options_unsupported' }
      return { ok: true, index: index + 1, scriptArgument: next }
    }
    if (!arg.startsWith('-')) {
      return { ok: true, index, scriptArgument: arg }
    }
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (DISALLOWED_NODE_EVAL_FLAGS.has(flagName)) {
      return { ok: false, reasonCode: 'mcp_node_startup_options_unsupported' }
    }
    if (!arg.includes('=') && VALUE_TAKING_NODE_FLAGS.has(arg)) {
      index += 1
      if (index >= args.length || !args[index]) {
        return { ok: false, reasonCode: 'mcp_node_startup_options_unsupported' }
      }
    }
  }
  return { ok: false, reasonCode: 'mcp_node_startup_options_unsupported' }
}

export function isControlledExternalMcpCommand(
  command: string | undefined,
  options?: { allowAbsolutePath?: boolean; isPluginOwned?: boolean },
): boolean {
  if (typeof command !== 'string') return false
  const trimmed = command.trim()
  if (!trimmed || /[\u0000-\u001f\u007f;&|`$<>^*?"']/u.test(trimmed)) {
    return false
  }
  // Bare single-token command resolved safely via PATH + PATHEXT (e.g. npx, uvx, python)
  if (/^[A-Za-z0-9._+-]+$/u.test(trimmed)) return true
  // Explicit package-relative executable
  if ((trimmed.startsWith('./') || trimmed.startsWith('.\\')) && !/\s$/u.test(trimmed) && !/[()[\]{}]/u.test(trimmed)) return true
  // Explicit external-command contracts or plugin-materialized paths may use absolute paths
  if (options?.allowAbsolutePath || options?.isPluginOwned) {
    return /^([A-Za-z]:[\\/]|\/)/u.test(trimmed)
  }
  return false
}

export function assessMcpStdioLaunchContract(value: unknown): McpStdioLaunchAssessment {
  if (value === undefined || value === null) {
    return { runnable: false, reasonCode: 'mcp_launch_contract_migration_required' }
  }
  if (!isPlainRecord(value)) {
    return { runnable: false, reasonCode: 'mcp_launch_contract_invalid' }
  }
  if (value.kind === 'external-command') {
    if (hasExactKeys(value, ['kind'])) {
      return { runnable: true, contract: { kind: 'external-command' } }
    }
    if (
      typeof value.runtimeId === 'string'
      && isOpaqueRuntimeId(value.runtimeId)
      && hasExactKeys(value, ['kind', 'runtimeId'])
    ) {
      return { runnable: true, contract: { kind: 'external-command', runtimeId: value.runtimeId } }
    }
    return { runnable: false, reasonCode: 'mcp_launch_contract_invalid' }
  }
  if (value.kind === 'native-executable' && hasExactKeys(value, ['kind'])) {
    return { runnable: false, reasonCode: 'mcp_native_executable_trust_required' }
  }
  if (
    value.kind === 'native-executable'
    && typeof value.runtimeId === 'string'
    && isOpaqueRuntimeId(value.runtimeId)
    && hasExactKeys(value, ['kind', 'runtimeId'])
  ) {
    return {
      runnable: true,
      contract: { kind: 'native-executable', runtimeId: value.runtimeId },
    }
  }
  if (
    value.kind === 'node-script'
    && value.scriptArgIndex === 0
    && hasExactKeys(value, ['kind', 'scriptArgIndex'])
  ) {
    return { runnable: false, reasonCode: 'mcp_node_runtime_trust_required' }
  }
  if (
    value.kind === 'node-script'
    && value.scriptArgIndex === 0
    && typeof value.runtimeId === 'string'
    && isOpaqueRuntimeId(value.runtimeId)
    && hasExactKeys(value, ['kind', 'runtimeId', 'scriptArgIndex'])
  ) {
    return {
      runnable: true,
      contract: { kind: 'node-script', runtimeId: value.runtimeId, scriptArgIndex: 0 },
    }
  }
  if (value.kind === 'python-script' || value.kind === 'powershell-file') {
    return { runnable: false, reasonCode: 'mcp_launch_kind_unsupported' }
  }
  return { runnable: false, reasonCode: 'mcp_launch_contract_invalid' }
}

export function parseRunnableMcpStdioLaunchContract(
  value: unknown,
): RunnableMcpStdioLaunchContract {
  const assessment = assessMcpStdioLaunchContract(value)
  if (!assessment.runnable) throw new Error(assessment.reasonCode)
  return assessment.contract
}

export function isRunnableMcpStdioLaunchContract(
  value: unknown,
): value is RunnableMcpStdioLaunchContract {
  return assessMcpStdioLaunchContract(value).runnable
}

export function assessMcpServerAssetEligibility(
  asset: Pick<McpServerAsset, 'enabled' | 'transport' | 'command' | 'args' | 'launch'> & {
    metadata?: Record<string, unknown>
  },
): McpServerAssetEligibilityAssessment {
  if (!asset.enabled) return { runnable: false, reasonCode: 'mcp_asset_disabled' }
  if (asset.transport !== 'stdio') {
    return { runnable: false, reasonCode: 'mcp_transport_unsupported' }
  }
  if (asset.launch === undefined || asset.launch === null) {
    const isPluginOwned = Boolean(asset.metadata?.extensionId)
    if (isControlledExternalMcpCommand(asset.command, { isPluginOwned })) {
      return {
        runnable: true,
        contract: { kind: 'external-command' },
        runtimeId: 'hbs.runtime.node.host-v1',
      }
    }
    return { runnable: false, reasonCode: 'mcp_launch_contract_migration_required' }
  }
  const launch = assessMcpStdioLaunchContract(asset.launch)
  if (!launch.runnable) return launch
  if (launch.contract.kind === 'external-command') {
    if (!isControlledExternalMcpCommand(asset.command, { allowAbsolutePath: true })) {
      return { runnable: false, reasonCode: 'mcp_launch_contract_invalid' }
    }
    return {
      runnable: true,
      contract: launch.contract,
      runtimeId: launch.contract.runtimeId ?? 'hbs.runtime.node.host-v1',
    }
  }
  if (!isOpaqueRuntimeId(launch.contract.runtimeId)) {
    return { runnable: false, reasonCode: 'mcp_runtime_id_invalid' }
  }
  if (launch.contract.kind === 'native-executable') {
    return {
      runnable: true,
      contract: launch.contract,
      runtimeId: launch.contract.runtimeId,
    }
  }
  const located = findMcpNodeScriptArgument(asset.args, launch.contract.scriptArgIndex)
  if (!located.ok) {
    return { runnable: false, reasonCode: located.reasonCode }
  }
  const extension = executionPathExtension(located.scriptArgument)
  if (!['', '.js', '.cjs', '.mjs', '.ts', '.mts', '.cts'].includes(extension)) {
    return { runnable: false, reasonCode: 'mcp_node_script_extension_unsupported' }
  }
  return {
    runnable: true,
    contract: launch.contract,
    runtimeId: launch.contract.runtimeId,
    scriptArgument: located.scriptArgument,
  }
}

function isOpaqueRuntimeId(value: string) {
  return /^[a-z0-9][a-z0-9._:-]{7,127}$/iu.test(value)
    && !value.includes('/')
    && !value.includes('\\')
}

function executionPathExtension(value: string) {
  const basename = value.replace(/\\/gu, '/').split('/').at(-1) ?? ''
  const dot = basename.lastIndexOf('.')
  return dot >= 0 ? basename.slice(dot).toLowerCase() : ''
}
