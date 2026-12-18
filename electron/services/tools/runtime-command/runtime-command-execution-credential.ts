// SPDX-License-Identifier: MPL-2.0
import { credentialPlatform } from '../../host/platform-composition'
import { createHash, randomBytes as cryptoRandomBytes, randomUUID } from 'crypto'
import {
  validateRuntimeCommandExecutionId,
  validateRuntimeCommandLeaseTokenHash,
} from './runtime-command-execution-identity'
import type {
  RuntimeCommandExecutionId,
  RuntimeCommandExecutionLeaseBinding,
  RuntimeCommandLeaseTokenHash,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import type { RuntimeCommandExecutionControlPrepareInput } from '../../sandbox/native/runtime-command-execution-control-store'

export type RuntimeCommandExecutionCredentialErrorCode =
  | 'runtime_command_execution_credential_protection_unavailable'
  | 'runtime_command_execution_credential_invalid'
  | 'runtime_command_execution_lease_already_consumed'

export class RuntimeCommandExecutionCredentialError extends Error {
  readonly name = 'RuntimeCommandExecutionCredentialError'

  constructor(readonly code: RuntimeCommandExecutionCredentialErrorCode) {
    super(code)
  }
}

export interface RuntimeCommandExecutionCredentialProtector {
  isAvailable(): boolean | Promise<boolean>
  encrypt(value: string): Buffer | Promise<Buffer>
  decrypt(value: Buffer): string | Promise<string>
}

export interface RuntimeCommandPreparedExecutionCredential {
  readonly storeInput: RuntimeCommandExecutionControlPrepareInput
  readonly binding: RuntimeCommandExecutionLeaseBinding
}

export interface RuntimeCommandExecutionCredentialFactory {
  prepare(commandId?: string): RuntimeCommandPreparedExecutionCredential | Promise<RuntimeCommandPreparedExecutionCredential>
  recoverLeaseToken(input: Pick<
    RuntimeCommandExecutionControlPrepareInput,
    'executionId' | 'leaseTokenSha256' | 'encryptedLeaseCredential'
  >): string | Promise<string>
}

export function deriveRuntimeCommandBrokerEndpointRef(executionId: string): string {
  const validatedExecutionId = validateRuntimeCommandExecutionId(executionId)
  return `runtime-command-broker-endpoint-sha256:${sha256(validatedExecutionId)}`
}

export function createRuntimeCommandExecutionCredentialFactory(options: {
  protector: RuntimeCommandExecutionCredentialProtector
  randomUuid?: () => string
  randomBytes?: () => Buffer
  now?: () => string
}): RuntimeCommandExecutionCredentialFactory {
  const createUuid = options.randomUuid ?? randomUUID
  const createBytes = options.randomBytes ?? (() => cryptoRandomBytes(32))
  const now = options.now ?? (() => new Date().toISOString())

  async function requireProtector(): Promise<void> {
    let available = false
    try {
      available = await options.protector.isAvailable()
    } catch {
      available = false
    }
    if (!available) {
      throw credentialError('runtime_command_execution_credential_protection_unavailable')
    }
  }

  return {
    async prepare(commandId) {
      await requireProtector()
      if (commandId !== undefined) {
        validateCommandId(commandId)
      }
      const executionId = validateRuntimeCommandExecutionId(`runtime-execution-${createUuid()}`)
      const tokenBytes = createBytes()
      if (!Buffer.isBuffer(tokenBytes) || tokenBytes.length !== 32) {
        throw credentialError('runtime_command_execution_credential_invalid')
      }
      const leaseToken = tokenBytes.toString('base64')
      const leaseTokenHash = validateRuntimeCommandLeaseTokenHash(sha256(tokenBytes))
      let encrypted: Buffer
      try {
        encrypted = await options.protector.encrypt(leaseToken)
      } catch {
        throw credentialError('runtime_command_execution_credential_protection_unavailable')
      }
      if (!Buffer.isBuffer(encrypted) || encrypted.length < 8) {
        throw credentialError('runtime_command_execution_credential_invalid')
      }
      const brokerEndpointRef = deriveRuntimeCommandBrokerEndpointRef(executionId)
      let consumed = false
      const safeBinding = {
        executionId,
        leaseTokenHash,
        leaseEpoch: 1 as const,
        brokerEndpointRef,
      }
      const binding: RuntimeCommandExecutionLeaseBinding = {
        ...safeBinding,
        takeLeaseToken() {
          if (consumed) throw credentialError('runtime_command_execution_lease_already_consumed')
          consumed = true
          return leaseToken
        },
        toJSON() {
          return safeBinding
        },
      }
      return {
        storeInput: {
          executionId,
          leaseTokenSha256: leaseTokenHash,
          encryptedLeaseCredential: encrypted.toString('base64'),
          leaseEpoch: 1,
          brokerEndpointRef,
          observedAt: normalizeTimestamp(now()),
        },
        binding,
      }
    },
    async recoverLeaseToken(input) {
      await requireProtector()
      validateRuntimeCommandExecutionId(input.executionId)
      const expectedHash = validateRuntimeCommandLeaseTokenHash(input.leaseTokenSha256)
      let encrypted: Buffer
      let plaintext: string
      try {
        encrypted = strictBase64(input.encryptedLeaseCredential)
        plaintext = await options.protector.decrypt(encrypted)
      } catch {
        throw credentialError('runtime_command_execution_credential_invalid')
      }
      let token: Buffer
      try {
        token = strictBase64(plaintext)
      } catch {
        throw credentialError('runtime_command_execution_credential_invalid')
      }
      if (token.length !== 32 || sha256(token) !== expectedHash) {
        throw credentialError('runtime_command_execution_credential_invalid')
      }
      return plaintext
    },
  }
}

export function createElectronRuntimeCommandExecutionCredentialProtector(
  electronModule?: Pick<typeof import('electron'), 'safeStorage'>,
): RuntimeCommandExecutionCredentialProtector {
  const { available, encrypt, decrypt } = credentialPlatform.bindStorage(
    async () => (electronModule ?? await import('electron')).safeStorage,
  )
  return { isAvailable: available, encrypt, decrypt }
}

function validateCommandId(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value)) {
    throw credentialError('runtime_command_execution_credential_invalid')
  }
}

function strictBase64(value: string): Buffer {
  if (
    typeof value !== 'string'
    || value.length < 12
    || value.length > 8192
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw credentialError('runtime_command_execution_credential_invalid')
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) {
    throw credentialError('runtime_command_execution_credential_invalid')
  }
  return bytes
}

function normalizeTimestamp(value: string): string {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) throw credentialError('runtime_command_execution_credential_invalid')
  return new Date(timestamp).toISOString()
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function credentialError(code: RuntimeCommandExecutionCredentialErrorCode): RuntimeCommandExecutionCredentialError {
  return new RuntimeCommandExecutionCredentialError(code)
}
