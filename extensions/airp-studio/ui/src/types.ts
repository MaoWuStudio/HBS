// SPDX-License-Identifier: MPL-2.0
export interface TemplateSummary {
  id: string
  title: string
  description: string
}

export interface WorldInstance {
  id: string
  title: string
  template: string
  createdAt: number
}

export interface StudioProjectItem {
  id: string
  name: string
  rootCount: number
  primaryPathLabel: string
  pathSummary: string
  available: boolean
  pinned: boolean
}

export interface WorkspaceSlotsSnapshot {
  slotId: string
  activeProjectId: string | null
  panelOpen: boolean
  items: StudioProjectItem[]
}

export interface QuickAction {
  id: string
  label: string
  command: {
    type: 'open-app'
    appId: string
    params?: Record<string, string>
  }
}

export interface LibraryInfo {
  templates: TemplateSummary[]
  worlds: WorldInstance[]
  activeWorldId: string | null
  quickActions: QuickAction[]
}

export interface CheckpointRow {
  slot: string
  at: number
}

export interface SurfaceSlotEntry {
  id: string
  title: string
  kind: 'style-pack' | 'app-frame'
  targetSlot: string
  viewRef: string
  metadata?: Record<string, unknown>
}

export interface NodeRow {
  id: string
  parent: string | null
  level: number
  name: string
  x: number
  y: number
  outdoors: boolean
  objects: string[]
}

export interface EdgeRow {
  src: string
  dst: string
  points: [number, number][]
  meters: number
}

export interface ActorRow {
  id: string
  nickname: string
  handle: string
  persona: string
  memory: string
  height: number
  node: string
}

export interface DeviceRow {
  id: string
  ownerId: string
  name: string
  formFactor: string
  osSkin: string
  carriedByActorId: string | null
  placedAtNodeId: string | null
  battery: number
  network: string
  installedApps: string[]
}

export interface DeviceAccessItem {
  id: string
  ownerId: string
  name: string
  formFactor: string
  osSkin: 'ios' | 'android' | 'windows' | 'macos' | string
  battery: number
  powerOn: boolean
  charging: boolean
  access: 'carried' | 'nearby' | 'unreachable'
  network: string
  carriedByActorId: string | null
  placedAtNodeId: string | null
  placedAtName: string | null
  wallpaper: string | null
  installedApps: string[]
}

export interface FactRow {
  id: string
  truth: string
  views: Record<string, string>
}

export interface LoreRow {
  id: string
  text: string
  triggers: {
    keywords?: string[]
    pattern?: string
    nodes?: string[]
  }
}

export interface TraceRow {
  id: string
  node: string
  intents: unknown[]
  lanes: Array<{ actor?: string; status?: string; text?: string }>
  settlement: Array<{ actor?: string; text?: string }>
  at: number
}

export interface StudioSummary {
  world: {
    player: string
    title: string
    template: string
    timezone: string
    worldAt: number
    developerMode: number
  }
  actors: ActorRow[]
  devices: DeviceRow[]
  nodes: NodeRow[]
  edges: EdgeRow[]
  facts: FactRow[]
  lore: LoreRow[]
}

export interface NarrativeLine {
  id: string
  parent?: string | null
  actor: string
  kind?: string
  text: string
  at?: number
}

export interface PresentActor {
  id: string
  nickname: string
  handle?: string
  height?: number
}

export interface StagePosition {
  node: string
  x?: number
  y?: number
  inTransit: boolean
  destination?: string
  progress?: number
  etaMs?: number
  startAt?: number
  endAt?: number
}

export interface StageSnapshot {
  actor?: string
  title?: string
  node?: { id: string; name: string }
  position?: StagePosition
  clock?: { at: number; formatted?: string; light?: string; text?: string; phase?: string }
  lines?: NarrativeLine[]
  present?: PresentActor[]
  affordances?: string[]
  objectStates?: Record<string, { holder?: string | null; status?: string }>
  devices?: DeviceAccessItem[]
  developerMode?: boolean
  observations?: string[]
  lore?: { entries?: Array<{ id: string; text: string }>; deferred?: string[] } | unknown
}

export interface WorldMapData {
  nodes: NodeRow[]
  edges: EdgeRow[]
}

export interface ImThreadRow {
  id: string
  kind: 'dm' | 'group' | string
  name: string
  dormant?: number
  muted?: number
  unread: number
  memberCount: number
}

export interface ImMessageRow {
  seq: number
  channel?: string
  actor: string
  kind?: string
  body?: string
  payload?: Record<string, unknown>
  at?: number
  recalled?: boolean
}

export interface SocialCommentRow {
  id: string
  parentId: string | null
  text: string
  author: string
  at: number
  authorName: string
  replyToAuthorName?: string | null
}

export interface SocialAccountRow {
  id: string
  nickname: string
  handle: string
  avatar?: string
}

export interface SocialPostCard {
  id: string
  text: string
  author: string
  account: SocialAccountRow
  at: number
  visibility: string
  media: string[]
  views: number
  commentTotalCount: number
  likes: number
  bookmarks: number
  liked: boolean
  bookmarked: boolean
  repostCount: number
  quote?: { id: string; author: string; text: string; media?: string[] } | null
  isLongText: boolean
  excerptText: string
  previewComments: SocialCommentRow[]
}

export interface SocialTrendItem {
  tag: string
  rank: number
  heatScore: number
  postCount: number
  interactionCount: number
  badge?: 'boiling' | 'hot' | 'new' | null
  sample?: string
}

export interface ProfileData {
  id?: string
  nickname?: string
  handle?: string
  signature?: string
  avatar?: string
  location?: { node?: string; name?: string; mode?: string } | null
  history?: Array<{ field: string; oldValue: string; newValue: string; at: number }>
}

export interface NoticeRow {
  seq?: number
  kind: string
  ref?: string
  detail: string
  at: number
}

export interface ContextChip {
  key: string
  kind: 'node' | 'actor' | 'device' | 'fact' | 'lore' | 'skin' | 'line'
  id: string
  label: string
}

export interface SessionMessage {
  role: 'user' | 'assistant'
  text: string
  at: number
}

export type HubTabId = 'store' | 'library' | 'studio'
export type WorkMode = 'stage' | 'studio'
export type DeviceDockMode = 'minimized' | 'floating' | 'docked'
export type DeviceAppId = 'im' | 'social' | 'map' | 'life'
export type StudioManagerId = 'overview' | 'actors' | 'scenes' | 'rules'
