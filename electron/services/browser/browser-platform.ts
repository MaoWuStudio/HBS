// SPDX-License-Identifier: MPL-2.0
import type { HostEnvironment } from '../host/platform-environment'

export function selectBrowserPlatform({ platform }: HostEnvironment) {
  const consent = platform === 'win32' ? 'windows-hello' : platform === 'darwin' ? 'touch-id' : 'none'
  return Object.freeze({
    consent,
    defaultOsAuthForAutofill: consent !== 'none',
    localFileKey: (value: string) => platform === 'win32' ? value.toLowerCase() : value,
    importRoot: (env: NodeJS.ProcessEnv) => platform === 'win32' ? env.LOCALAPPDATA : undefined,
  })
}
