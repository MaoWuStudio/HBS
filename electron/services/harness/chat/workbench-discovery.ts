// SPDX-License-Identifier: MPL-2.0
import type { HarnessToolExecutionContext } from '@hongbaoshu/harness-core'
import { clockFacts, contextHeadroom } from '@shared/agents/predictionFacts'
import { localizeComposerCommands } from '@shared/commands/composerCommandCatalog'
import { commandInfo } from '@shared/commands/commandDirectory'
import { ZH_CN_COMPOSER_COMMAND_MESSAGES } from '@shared/i18n/catalogs/composerCommandMessages'

/** A read-only view inside an existing catalog. No slash parser, draft mutation or nested invocation. */
export function discoverWorkbench(context: HarnessToolExecutionContext, query: string, startedAt: number) {
  const scope = { scope: 'current_turn', revision: String(context.modelTurn), observedAt: Date.now() }
  if (query === '@time') return clockFacts(scope, { wall: true, startedAt })
  if (query === '@context') {
    const data = context.contextWindow?.read()
    const trigger = data?.auto_compact_trigger_tokens
    return contextHeadroom(scope, {
      source: 'Harness Core', automatic: typeof trigger === 'number', trigger: typeof trigger === 'number' ? trigger : null,
      capacity: typeof data?.input_capacity_tokens === 'number' && data.capacity_source === 'turn_configuration' ? data.input_capacity_tokens : null,
      estimated: typeof data?.estimated_input_tokens === 'number' ? data.estimated_input_tokens : null,
    })
  }
  if (query !== '@commands') return
  const available = new Set(context.availableToolNames)
  const commands = localizeComposerCommands(key => Reflect.get(ZH_CN_COMPOSER_COMMAND_MESSAGES, key) ?? key)
    .filter(command => ['context','goal','compact','skill','mcp'].includes(command.id))
    .map(command => {
      const definition = commandInfo(command)
      const tools = command.id === 'goal' ? ['get_goal','create_goal','update_goal'] : command.id === 'mcp' ? ['access_mcp_service'] : []
      return { id: definition.id, name: command.name, purpose: command.desc, input: command.id === 'compact' ? 'optional focus' : definition.input,
        effects: definition.effects, ownerTools: tools.filter(tool => available.has(tool)),
        requiresUser: true }
    })
  return { commands, restriction: '仅供建议，斜杠入口由用户选择。只有本轮可用工具按各自权限执行。交接并压缩由用户在上下文面板确认。' }
}
