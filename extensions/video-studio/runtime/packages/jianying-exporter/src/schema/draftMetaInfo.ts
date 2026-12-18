// SPDX-License-Identifier: MPL-2.0
import type { DraftContent } from './draftContent.ts'

export function metadataFor(content: DraftContent, draftRoot: string, draftDir: string) {
  return {
    draft_id: content.id, draft_name: content.name, draft_fold_path: draftDir, draft_root_path: draftRoot,
    tm_draft_create: content.create_time, tm_draft_modified: content.update_time, tm_duration: content.duration,
    tm_draft_removed: 0, draft_is_invisible: false, draft_cover: '', draft_type: '', draft_cloud_materials: [],
    draft_materials: [0, 1, 2, 3, 6, 7, 8].map(type => ({ type, value: [] })),
  }
}
export type DraftMetaInfo = ReturnType<typeof metadataFor>
