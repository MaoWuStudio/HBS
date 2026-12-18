// SPDX-License-Identifier: MPL-2.0
import { powerMonitor, type BrowserWindow } from 'electron'
import { nativeConsent } from './browser-native-consent'

export class BrowserOsAuth {
  private until = 0
  private epoch = 0
  private verifying?: Promise<void>
  private readonly invalidate = () => { this.until = 0; this.epoch++; this.verifying = undefined }
  constructor(private readonly owner: () => BrowserWindow, private readonly consent = nativeConsent) {
    powerMonitor.on('lock-screen', this.invalidate)
    powerMonitor.on('suspend', this.invalidate)
  }
  close() {
    this.invalidate()
    powerMonitor.removeListener('lock-screen', this.invalidate)
    powerMonitor.removeListener('suspend', this.invalidate)
  }
  async configured() {
    const result = await this.consent(this.owner(), false).catch(() => { throw new Error('browser_os_auth_failed') })
    if (result === 'NotConfiguredForUser' || result === 'DeviceNotPresent') return false
    if (result === 'Available' || result === 'DeviceBusy' || result === 'DisabledByPolicy') return true
    throw new Error('browser_os_auth_failed')
  }
  verify(options?: { fresh: boolean }): Promise<void> {
    if (options?.fresh) this.until = 0
    if (Date.now() < this.until) return Promise.resolve()
    if (this.verifying) return this.verifying
    const epoch = this.epoch
    this.verifying = this.consent(this.owner(), true).then(result => {
      if (epoch !== this.epoch) throw new Error('browser_os_auth_failed')
      if (result === 'Verified') this.until = Date.now() + 5 * 60 * 1000
      else if (result === 'Canceled') throw new Error('browser_os_auth_canceled')
      else if (result !== 'NotConfiguredForUser' && result !== 'DeviceNotPresent') throw new Error('browser_os_auth_failed')
    }, () => { throw new Error('browser_os_auth_failed') }).finally(() => { if (epoch === this.epoch) this.verifying = undefined })
    return this.verifying
  }
}
