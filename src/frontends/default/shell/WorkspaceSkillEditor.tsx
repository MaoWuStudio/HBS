// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef } from 'react'
import { usePrototypeAgentSkills } from '@/features/agent/prototypeAgentSkills'
import { ConfigurationMarkdownDocument } from '@/features/configuration/ConfigurationMarkdownDocument'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { ConfigurationTemplate } from '../templates/ConfigurationTemplate'

export default function WorkspaceSkillEditor({ path, collectionId, file, finish }: {
  path: string | null; collectionId: string; file?: File; finish: () => void
}) {
  const text = useAgentToolsText()
  const { newSkill, importDroppedFile, values, markdownDocument, error } = usePrototypeAgentSkills(path, true, { collectionId, onFinish: finish })
  const started = useRef(false)
  useEffect(() => {
    if (started.current) return
    started.current = true
    if (file) importDroppedFile(file)
    else newSkill()
  }, [file, importDroppedFile, newSkill])
  return <ConfigurationTemplate values={{ v: values.edShow ? values : {
    edShow: true, edCompact: true, edCrumb: text(file ? '导入技能' : '新建技能'), edClose: finish,
    edShowMeta: true, edHasNote: true, edNote: error ?? text('加载中…'),
  } }} slots={{ EditorDocument: markdownDocument ? () => <ConfigurationMarkdownDocument {...markdownDocument} /> : undefined }} />
}
