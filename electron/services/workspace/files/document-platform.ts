// SPDX-License-Identifier: MPL-2.0
import type { HostEnvironment } from '../../host/platform-environment'

export function selectDocumentPlatform({ platform, arch }: HostEnvironment) {
  if (platform === 'win32') return Object.freeze({ runtime: 'managed', preview: 'broker' } as const)
  if (platform === 'linux' || platform === 'darwin') {
    return Object.freeze({
      runtime: 'bundled',
      target: platform + '-' + arch,
      office: platform === 'linux' ? '/usr/bin/libreoffice' : '/Applications/LibreOffice.app/Contents/MacOS/soffice',
      preview: platform === 'linux' ? 'bubblewrap' : 'posix',
    } as const)
  }
  return Object.freeze({ runtime: 'unsupported', preview: 'none' } as const)
}
