// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCommandHelp, RuntimeDomainName, RuntimeDomainStatus } from './types'

export class RuntimeRegistry {
  private domains = new Map<RuntimeDomainName, RuntimeDomainStatus>()
  private commandHelp = new Map<string, RuntimeCommandHelp>()

  registerDomain(status: RuntimeDomainStatus) {
    this.domains.set(status.name, status)
  }

  registerCommand(help: RuntimeCommandHelp) {
    this.commandHelp.set(help.name, help)
    const domain = this.domains.get(help.domain)
    if (domain && !domain.commands.includes(help.name)) {
      domain.commands.push(help.name)
    }
  }

  listDomains() {
    return [...this.domains.values()]
  }

  loadDomain(domain: RuntimeDomainName) {
    const status = this.domains.get(domain)
    if (!status) return false
    status.loaded = true
    return true
  }

  unloadDomain(domain: RuntimeDomainName) {
    const status = this.domains.get(domain)
    if (!status) return false
    status.loaded = false
    return true
  }

  getCommandHelp(command: string) {
    return this.commandHelp.get(command) ?? null
  }

  getRuntimeStatus() {
    return {
      domains: this.listDomains(),
      commands: [...this.commandHelp.values()],
    }
  }
}
