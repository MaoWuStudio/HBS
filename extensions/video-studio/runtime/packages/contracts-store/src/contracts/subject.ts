// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { decode, dictionary, id, natural } from './schema.ts'
import type { Contract } from './schema.ts'

const shared = {
  id, name: id, source: z.string().optional(), c1: z.string().optional(), c2: z.string().optional(),
  summary: z.string().optional(), updatedAt: natural.optional(), tokens: dictionary(z.string()).optional(),
}
const profile = z.strictObject({
  voiceProfileId: id, consentVerified: z.boolean(), referenceMediaPath: id, referenceText: z.string(), styles: z.string().array(),
})
const subject = z.discriminatedUnion('kind', [
  z.strictObject({ ...shared, kind: z.enum(['ds', 'char', 'brand']) }),
  z.strictObject({ ...shared, kind: z.literal('voice'), ...profile.shape }),
])
export type Subject = Contract<typeof subject>
export type VoiceProfile = Contract<typeof profile>
export const parseSubject = (input: unknown) => decode(subject, input)
export const parseVoiceProfile = (input: unknown) => decode(profile, input)
