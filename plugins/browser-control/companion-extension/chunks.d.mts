// SPDX-License-Identifier: MPL-2.0
export const maxFrameBytes: number
export const maxMessageBytes: number
export function splitMessage(message: object): Generator<object>
export class MessageAssembler {
  accept(frame: unknown): unknown
  close(): void
}
