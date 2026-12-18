// SPDX-License-Identifier: MPL-2.0
import type { Cartridge, NodeSeed, Point } from '../types.js'

function node(id: string, parent: string | null, level: number, name: string, x: number, y: number, outdoors = false, objects: string[] = []): NodeSeed {
  return { id, parent, level, name, x, y, outdoors, objects }
}

function connect(nodes: NodeSeed[], links: [string, string][]): Cartridge['edges'] {
  const find = (id: string) => nodes.find(n => n.id === id)!
  return links.map(([from, to]) => {
    const a = find(from)
    const b = find(to)
    const points: Point[] = [[a.x, a.y], [b.x, a.y], [b.x, b.y]]
    return { from, to, points: points.filter((p, i) => !i || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]) }
  })
}

const starterNodes = [
  node('root', null, 1, '默认区域', 0, 0, true),
  node('scene-main', 'root', 2, '初始场景', 10, 10, false, []),
]

const blankWorld: Cartridge = {
  id: 'blank-world',
  title: '空白模板',
  description: '基础工程骨架占位。',
  player: 'self',
  timezone: 'Asia/Shanghai',
  startAt: Date.UTC(2026, 8, 7, 1),
  nodes: starterNodes,
  edges: connect(starterNodes, [['root', 'scene-main']]),
  actors: [
    { id: 'self', name: '主角', height: 170, node: 'scene-main', persona: '' },
  ],
  devices: [],
  friends: [],
  channels: [],
  posts: [],
  schedules: [],
  facts: [],
  lore: [],
}

export const builtinCartridges = [blankWorld]
