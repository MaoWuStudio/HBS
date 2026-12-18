// SPDX-License-Identifier: MPL-2.0
import { randomInt } from 'node:crypto'
import type { HarnessContentPart } from '@hongbaoshu/harness-core'
import type { ModelProbe } from '@shared/providers/providerModelGovernance'

// One red 32×32 MPEG-4 frame. Generated offline from a solid color, without metadata.
const redFrame = 'AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAALG1kYXQAAAGzABAHAAABthYFGFBtgsgeEbbfvwAAwkYUG2CyB4Rtt+8AAAMLbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlp0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAgAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHSbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABfW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAT1zdGJsAAAA2XN0c2QAAAAAAAAAAQAAAMltcDR2AAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAIABIAAAASAAAAAAAAAABCkxhdmMgbXBlZzQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAT2VzZHMAAAAAA4CAgD4AAQAEgICAMCARAAAAAAMNQAAAASAFgICAHgAAAbABAAABtYkTAAABAAAAASAAxI2IAA0BBAQUQwaAgIABAgAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAw1AAAABIAAAABhzdHRzAAAAAAAAAAEAAAABAABAAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAUc3RzegAAAAAAAAAkAAAAAQAAABRzdGNvAAAAAAAAAAEAAAAsAAAAPXVkdGEAAAA1bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdA=='

function tone() {
  const bytes = Buffer.alloc(44 + 16_000 * 2)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16_000, 24)
  bytes.writeUInt32LE(32_000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(bytes.length - 44, 40)
  for (let i = 0; i < 16_000; i++) bytes.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * i * 440 / 16_000)), 44 + i * 2)
  return bytes.toString('base64')
}

export async function probeSample(item: ModelProbe) {
  let prompt = 'Reply with the single word ready.'
  let expected = 'ready'
  const content: HarnessContentPart[] = []
  if (item === 'tools') prompt = 'Call hbs_probe once. Then respond with exactly the token returned by the tool. Do not invent it or add explanations.'
  if (item === 'strictJson') prompt = 'Return a JSON object with the single field result set to the string ready.'
  if (item.includes('/')) {
    const audio = item === 'audio/wav'
    const image = item === 'image/png' || item === 'image/jpeg'
    expected = audio ? 'tone' : 'red'
    prompt = audio ? 'Which sound is present? Respond with one word: speech, silence or tone.'
      : 'What is the dominant color? Respond with one English color word.'
    let data = audio ? tone() : redFrame
    if (image) {
      expected = ['red', 'blue', 'green', 'yellow'][randomInt(4)]
      const sharp = (await import('sharp')).default
      const pixels = sharp({ create: { width: 64, height: 64, channels: 3, background: expected } })
      data = (await (item === 'image/png' ? pixels.png() : pixels.jpeg()).toBuffer()).toString('base64')
    }
    content.push({ type: image ? 'image' : 'file', source: { type: 'base64', data, mediaType: item } })
  }
  content.push({ type: 'text', text: prompt })
  return { content, expected }
}
