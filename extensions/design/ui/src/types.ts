// SPDX-License-Identifier: MPL-2.0
export type ArtifactKind = 'ui' | 'img' | 'vid' | 'pres'
export type SubjectKind = 'ds' | 'char' | 'brand'
export type IntentVerb = 'move' | 'change' | 'add' | 'delete' | 'note'

export interface DesignTemplate {
  id: string
  kind: ArtifactKind
  name: string
  desc: string
}

export interface DesignSubject {
  id: string
  kind: SubjectKind
  name: string
  source: string
  c1: string
  c2: string
  summary: string
  updatedAt: number
}

export interface ArtboardElement {
  id: string
  label: string
  role: string
  tokenBg: string
  tokenText: string
  radius: number
  padding: number
  text: string
  sourceHint: string
}

export interface DesignArtboard {
  id: string
  projectId: string
  title: string
  viewport: string
  stateName: string
  elements: ArtboardElement[]
  directEdits: number
  updatedAt: number
}

export interface IntentNote {
  id: string
  projectId: string
  seq: number
  boardId: string
  elementId: string
  elementLabel: string
  verb: IntentVerb
  note: string
  sourceHint: string
  createdAt: number
}

export interface DesignProject {
  id: string
  name: string
  kind: 'draft' | 'adopted'
  artifactKind: ArtifactKind
  templateId: string
  pathHint: string
  summary: string
  subjectIds: string[]
  starred: boolean
  updatedAt: number
}

export interface DesignCatalog {
  projects: DesignProject[]
  subjects: DesignSubject[]
  templates: DesignTemplate[]
  quickActions: Array<{
    id: string
    label: string
    command: { type: 'open-app'; appId: string; params?: Record<string, string> }
  }>
}

export interface ProjectDetail {
  project: DesignProject
  artboards: DesignArtboard[]
  intentNotes: IntentNote[]
}

export interface DesignWorkspaceSlotItem {
  id: string
  name: string
  rootCount: number
  primaryPathLabel: string
  pathSummary: string
  available: boolean
  pinned: boolean
}

export interface DesignWorkspaceSlotsSnapshot {
  slotId: string
  activeProjectId: string | null
  panelOpen: boolean
  items: DesignWorkspaceSlotItem[]
}
