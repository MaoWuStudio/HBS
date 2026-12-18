// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { HbsModelPurpose } from '@hongbaoshu/frontend-api/plugin'
import type { ExtensionManager } from './extension-manager'

export const mediaOperations = { live: 'speech.live', image: 'image.generate', 'image-edit': 'image.edit', video: 'video.generate', model3d: 'model3d.generate', tts: 'speech.synthesize', stt: 'speech.transcribe' } as const

/** A task and an app purpose may use the same public name. Keep independent scopes. */
export function purposeRoute(app: string, generation: string, purpose: HbsModelPurpose) {
  const kind = purpose.capabilities?.find((value): value is keyof typeof mediaOperations => Object.hasOwn(mediaOperations, value))
  const purposeId = createHash('sha256').update(JSON.stringify([app, generation, purpose.id])).digest('hex')
  return { purposeId, capability: kind ? mediaOperations[kind] : 'text.generate' }
}

export function modelPurposes(consumers: ReturnType<ExtensionManager['readWorkbenchInstallations']>) {
  return consumers.flatMap(({ id, manifest, generation, lineage, contentDigest, enabled, installed }) => {
    if (!enabled || !installed) return []
    return manifest.contributes.apps.flatMap(app => {
      const picker = app.requirements?.find(req => req.capability === 'modelPickerV1')
      if (picker?.capability !== 'modelPickerV1') return []
      return (picker.purposes ?? []).filter(purpose => !purpose.capabilities?.includes('live')).map(purpose => ({
        ...purposeRoute(app.id, JSON.stringify([lineage, generation, contentDigest]), purpose), installationId: id,
        label: [manifest.name, app.title, purpose.label].join(' · '), localOnly: !!purpose.localOnly,
        required: purpose.capabilities?.length ? purpose.capabilities : ['chat'] as const,
      }))
    })
  })
}
