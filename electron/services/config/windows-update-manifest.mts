// SPDX-License-Identifier: MPL-2.0

import { createPublicKey, verify, type KeyObject } from 'node:crypto'

function decode(value: unknown): Buffer {
  if (typeof value !== 'string' || !value) throw new Error('缺少更新签名或公钥。')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('更新签名或公钥格式无效。')
  return bytes
}

export function readWindowsUpdateKey(value: unknown): KeyObject {
  const der = decode(value)
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(der)) {
    throw new Error('更新公钥必须为 Ed25519。')
  }
  return key
}

// GitHub adds release notes, a title and the tag after parsing the YAML. Sign
// the NSIS download and rollout fields in a fixed order, independent of YAML formatting.
export function windowsUpdatePayload(info: unknown): Buffer {
  if (!info || typeof info !== 'object' || !('version' in info) || typeof info.version !== 'string'
    || !('files' in info) || !Array.isArray(info.files) || info.files.length !== 1
    || 'packages' in info || ('tag' in info && info.tag !== 'v' + info.version)) {
    throw new Error('Windows 更新清单或版本标签无效。')
  }
  const file: unknown = info.files[0]
  if (!file || typeof file !== 'object' || !('url' in file) || file.url !== `HongBaoShu-Setup-${info.version}.exe`
    || !('path' in info) || info.path !== file.url
    || !('sha512' in file) || decode(file.sha512).length !== 64 || !('sha512' in info) || info.sha512 !== file.sha512
    || !('size' in file) || typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size <= 0) {
    throw new Error('Windows 更新安装包信息无效。')
  }
  return Buffer.from(JSON.stringify([
    'com.hongbaoshu.workbench/nsis/v1', info.version, file.url, file.size, file.sha512,
    'isAdminRightsRequired' in file && file.isAdminRightsRequired === true,
    'releaseDate' in info ? info.releaseDate : null,
    'minimumSystemVersion' in info ? info.minimumSystemVersion : null,
    'stagingPercentage' in info ? info.stagingPercentage : null,
  ]))
}

export function verifyWindowsUpdate(info: unknown, key: KeyObject): void {
  if (!info || typeof info !== 'object' || !('hbsSignature' in info)
    || !verify(null, windowsUpdatePayload(info), key, decode(info.hbsSignature))) {
    throw new Error('Windows 更新清单签名验证失败。')
  }
}
