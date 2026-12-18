// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCommandEvent,
  RuntimeCommandResult,
  RuntimeDomainStatus,
} from './types'
import { RuntimeRegistry } from './runtime-registry'
import { runJsonVcrSync } from '../../providers/testing/provider-vcr-harness'
import { RecoveryPolicyError } from '@shared/runtime/recoveryPolicy'

export const HONGBAOSHU_RUNTIME_TOOL_NAMES = [
  'runtime.list_domains',
  'runtime.get_status',
] as const

export type HongBaoShuRuntimeToolName = typeof HONGBAOSHU_RUNTIME_TOOL_NAMES[number]

const MAX_RUNTIME_COMMAND_EVENTS = 80
const MAX_RUNTIME_STATUS_COMMAND_EVENTS = 20

export class HongBaoShuRuntimeService {
  readonly registry = new RuntimeRegistry()
  readonly commandEvents: RuntimeCommandEvent[] = []

  constructor(readonly workspaceRoot: string) {
    this.registerRuntimeControlDomain()
  }

  execute(
    command: HongBaoShuRuntimeToolName,
    input: Record<string, unknown>,
  ): RuntimeCommandResult {
    let result: RuntimeCommandResult
    try {
      result = runJsonVcrSync<RuntimeCommandResult>({
        namespace: 'runtime-host',
        provider: 'hongbaoshu-runtime',
        operation: command,
        request: {
          workspaceRoot: this.workspaceRoot,
          command,
          input,
        },
        create: () => this.executeInternal(command),
      })
    } catch (error) {
      if (!(error instanceof RecoveryPolicyError)) {
        throw error
      }
      result = this.error(command, error.code, error.message, {
        recoveryPolicy: error.policy,
      })
    }

    if (command !== 'runtime.get_status') {
      this.recordCommandEvent(command, result)
    }

    if (command === 'runtime.get_status' && result.ok) {
      result = {
        ...result,
        data: {
          ...(result.data ?? {}),
          command_events: this.getCommandEventsStatusProjection(),
        },
      }
    }

    return result
  }

  listCommandEvents() {
    return [...this.commandEvents]
  }

  private executeInternal(command: HongBaoShuRuntimeToolName): RuntimeCommandResult {
    switch (command) {
      case 'runtime.list_domains':
        return this.ok(command, {
          domains: this.registry.listDomains(),
        })
      case 'runtime.get_status':
        return this.ok(command, {
          runtime: this.registry.getRuntimeStatus(),
          tool_surface_contract: {
            schemaVersion: '2026-07-01.runtime-status-tool-surface-contract.v1',
            loadedCapabilitiesAreCurrentCallableTools: false,
            callableToolsAuthority: 'current_provider_tool_schema',
            callableToolsAreAutoExecutable: false,
            fullAccessBypassesBroadShell: false,
          },
        })
    }
  }

  private registerRuntimeControlDomain() {
    const domain: RuntimeDomainStatus = {
      name: 'runtime',
      loaded: true,
      commands: [],
      why: 'Expose Host-owned runtime registry and status readback without expanding the Provider tool surface.',
      compatibility: 'Shared by provider adapters as an internal control and diagnostics surface.',
      experiments: ['domain registry visibility', 'command event visibility'],
    }
    this.registry.registerDomain(domain)

    for (const [name, summary] of [
      ['runtime.list_domains', 'List active Runtime domains and registered control commands.'],
      ['runtime.get_status', 'Read Runtime registry, tool-surface contract, and recent command events.'],
    ] as const) {
      this.registry.registerCommand({
        name,
        domain: 'runtime',
        summary,
        why: domain.why,
        compatibility: domain.compatibility,
        experiments: domain.experiments,
        actionKind: 'read',
        readOnly: true,
      })
    }
  }

  private getCommandEventsStatusProjection(limit = MAX_RUNTIME_STATUS_COMMAND_EVENTS) {
    const events = this.listCommandEvents()
    return {
      total: events.length,
      limit,
      events: events.slice(0, limit),
    }
  }

  private recordCommandEvent(
    command: HongBaoShuRuntimeToolName,
    result: RuntimeCommandResult,
  ) {
    const event: RuntimeCommandEvent = {
      id: `runtime-command-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      recordedAt: Date.now(),
      command,
      ok: result.ok,
      transportScope: 'main_process_shared',
      workspaceRoot: this.workspaceRoot,
      ...(!result.ok && result.error?.code ? { errorCode: result.error.code } : {}),
    }

    this.commandEvents.unshift(event)
    if (this.commandEvents.length > MAX_RUNTIME_COMMAND_EVENTS) {
      this.commandEvents.length = MAX_RUNTIME_COMMAND_EVENTS
    }
  }

  private ok(command: HongBaoShuRuntimeToolName, data: Record<string, unknown>): RuntimeCommandResult {
    return {
      ok: true,
      command,
      data,
    }
  }

  private error(
    command: HongBaoShuRuntimeToolName,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ): RuntimeCommandResult {
    return {
      ok: false,
      command,
      error: {
        code,
        message,
        ...(details ? { details } : {}),
      },
    }
  }
}
