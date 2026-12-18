// SPDX-License-Identifier: MPL-2.0
export type RuntimeAdapterId =
  | 'claude_cli_stdio_mcp'
  | 'claude_cli_persistent_mcp'
  | 'codex_cli_prompt_bridge'
  | 'grok_build_acp_bridge'

export interface RuntimeAdapterProfile {
  id: RuntimeAdapterId
  label: string
  backendType: 'claude_code' | 'codex' | 'grok_build' | 'native_agent'
  provider: string
  transport: 'shared_mcp' | 'stdio_mcp' | 'prompt_bridge' | 'acp'
  runtimeCommands: 'attached' | 'unavailable'
  sharedRuntimeVisible: boolean
  status: 'active' | 'isolated' | 'pending'
  why: string
}

const RUNTIME_ADAPTER_PROFILES: RuntimeAdapterProfile[] = [
  {
    id: 'claude_cli_stdio_mcp',
    label: 'Claude CLI Transport',
    backendType: 'claude_code',
    provider: 'claude_code_cli',
    transport: 'prompt_bridge',
    runtimeCommands: 'unavailable',
    sharedRuntimeVisible: false,
    status: 'isolated',
    why: 'Claude CLI 作为外部 CLI transport 运行，不再挂载旧 MCP，也不把 CLI-native tool event 定义为 HBS tool fact。',
  },
  {
    id: 'claude_cli_persistent_mcp',
    label: 'Claude Persistent CLI Transport',
    backendType: 'claude_code',
    provider: 'claude_code_persistent_cli',
    transport: 'prompt_bridge',
    runtimeCommands: 'unavailable',
    sharedRuntimeVisible: false,
    status: 'isolated',
    why: 'Claude 常驻 CLI 作为外部 CLI transport 运行，不再挂载旧 MCP，也不恢复 HBS permission bridge。',
  },
  {
    id: 'codex_cli_prompt_bridge',
    label: 'Codex CLI Transport',
    backendType: 'codex',
    provider: 'codex_cli',
    transport: 'prompt_bridge',
    runtimeCommands: 'unavailable',
    sharedRuntimeVisible: false,
    status: 'isolated',
    why: 'Codex CLI 作为外部 CLI transport 运行；HBS 只管理启动边界和结果回收，不把 CLI 内部工具事件定义为 HBS tool fact。',
  },
  {
    id: 'grok_build_acp_bridge',
    label: 'Grok Build ACP Transport',
    backendType: 'grok_build',
    provider: 'grok_build_cli',
    transport: 'acp',
    runtimeCommands: 'unavailable',
    sharedRuntimeVisible: false,
    status: 'isolated',
    why: 'Grok Build 作为隔离的第三方 CLI 子代理通过 ACP 运行；HBS 不挂载补充工具或 MCP，也不把 provider-observed 工具事件定义为 HBS Host tool fact。',
  },
]

export function getRuntimeAdapterProfile(adapterId: RuntimeAdapterId) {
  const profile = RUNTIME_ADAPTER_PROFILES.find((item) => item.id === adapterId)
  if (!profile) {
    throw new Error(`未知 Runtime Adapter: ${adapterId}`)
  }
  return profile
}

export function buildRuntimeAdapterSystemPrompt(
  basePrompt: string | undefined,
  profile: RuntimeAdapterProfile,
) {
  const runtimeNote = profile.runtimeCommands === 'attached'
    ? [
        '[HongBaoShu Runtime Adapter]',
        `当前后端适配器：${profile.label}。`,
        'For workspace file reads, searches, and directory listings, prefer the currently mounted structured file tools over shell commands.',
        'Observe the exact target before writing. Use the mounted file write/edit tools only when their provider schemas are present.',
        'Do not infer execution from prose and do not invent Runtime results.',
      ].join('\n')
    : [
        '[HongBaoShu Runtime Adapter]',
        `当前后端适配器：${profile.label}。`,
        'HongBaoShu Runtime commands are not attached to this backend. Use only the backend-native tools that are actually visible in the current request.',
        'Do not claim HongBaoShu Runtime execution and do not invent Runtime results.',
      ].join('\n')

  if (!basePrompt?.trim()) {
    return runtimeNote
  }

  return `${basePrompt.trim()}\n\n${runtimeNote}`
}
