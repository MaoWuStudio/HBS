// SPDX-License-Identifier: MPL-2.0
import type { Cartridge, NodeSeed, Point } from '../../../../extensions/airp-studio/runtime/src/types'
import { buildCartridgePackage } from '../../../../extensions/airp-studio/runtime/src/storage/library-store'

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

const parentLinks = (nodes: NodeSeed[]): [string, string][] => nodes.flatMap(n => (n.parent ? [[n.parent, n.id] as [string, string]] : []))
const startAt = Date.UTC(2026, 8, 7, 7)

const campusNodes: NodeSeed[] = [
  node('jiangcheng', null, 1, '江城', -500, -300, true),
  node('campus', 'jiangcheng', 2, '江城大学东校区', 0, 0, true),
  node('road', 'jiangcheng', 2, '大学路', 740, 110, true),
  node('dorm', 'campus', 3, '东三公寓', 25, 36),
  node('room302', 'dorm', 4, '302 寝室', 29, 42),
  node('desk', 'room302', 5, '东三公寓·床位1书桌', 31, 43, false, ['书桌', '床铺']),
  node('canteen', 'campus', 3, '二食堂', 148, 91, false, ['售餐窗口']),
  node('a3', 'campus', 3, 'A3 教学楼', 210, 200),
  node('field', 'campus', 3, '东区运动场', 360, 72, true, ['跑道', '看台']),
  node('metro', 'campus', 3, '东校门地铁口', 650, 105, true),
  node('ktv', 'road', 3, '大学路星聚汇 KTV', 820, 140, false, ['点歌屏']),
  node('cat-cafe', 'road', 3, '日落猫咖', 790, 220, false, ['临窗沙发']),
]
for (let floor = 1; floor <= 5; floor++) {
  campusNodes.push(
    node('a3-floor' + floor, 'a3', 4, 'A3 教学楼 ' + floor + 'F', 210, 200 + floor * 5),
    node('a3-class' + floor, 'a3-floor' + floor, 5, 'A3 ' + floor + '01 教室', 216, 200 + floor * 5, false, ['讲台', '课桌']),
  )
}

export const campusDailyFixture: Cartridge = {
  id: 'campus-daily',
  title: '多设备校园测试包',
  description: '用于引擎移动、设备与社交集成测试的夹具。',
  player: 'self',
  timezone: 'Asia/Shanghai',
  startAt,
  nodes: campusNodes,
  edges: connect(campusNodes, [...parentLinks(campusNodes), ['dorm', 'field'], ['dorm', 'canteen'], ['canteen', 'a3'], ['a3', 'field'], ['field', 'metro'], ['metro', 'road']]),
  actors: [
    { id: 'self', name: '小禾', height: 168, node: 'desk', persona: '江城大学学生。喜欢把沿途的小发现记下来。' },
    { id: 'lin', name: '林屿', height: 181, node: 'desk', persona: '跑步爱好者，习惯先行动再解释，说话简短。' },
    { id: 'qiao', name: '乔安', height: 163, node: 'canteen', persona: '关注校园生活的细节，喜欢交换食堂见闻。' },
    { id: 'yu', name: '余白', height: 176, node: 'room302', persona: '摄影社成员，常留意窗外的光影与人的表情。' },
  ],
  devices: [
    { id: 'self-phone', owner: 'self', name: '轻薄玻璃手机', form: 'phone', skin: 'ios' },
    { id: 'self-laptop', owner: 'self', name: '轻薄笔记本', form: 'laptop', skin: 'macos', placed: 'desk' },
    { id: 'lin-phone', owner: 'lin', name: '运动手机', form: 'phone', skin: 'android' },
    { id: 'qiao-phone', owner: 'qiao', name: '随身手机', form: 'phone', skin: 'ios' },
    { id: 'yu-phone', owner: 'yu', name: '影像手机', form: 'phone', skin: 'android' },
    { id: 'yu-laptop', owner: 'yu', name: '工作笔记本', form: 'laptop', skin: 'windows', placed: 'desk' },
  ],
  friends: [['self', 'lin'], ['self', 'qiao'], ['self', 'yu']],
  channels: [
    { id: 'class', name: '班级群', members: ['self', 'lin', 'qiao', 'yu'], dormant: 42 },
    { id: 'dorm-chat', name: '四人寝室', members: ['self', 'lin', 'qiao', 'yu'] },
    { id: 'weekend', name: '周末小组', members: ['self', 'qiao', 'yu'] },
  ],
  posts: [
    { author: 'lin', text: '操场内圈刚画了新线。 #测试动态' },
    { author: 'yu', text: '窗外最后一盏灯还亮着。 #东三公寓夜话' },
    { author: 'qiao', text: '二食堂的番茄汤值得一试。 #食堂测评' },
    { author: 'self', text: '今天在自习室找到了靠窗的位置。 #期末周破防' },
  ],
  facts: [],
  lore: [{ id: 'track', text: '操场内圈一圈四百米。', keywords: ['跑步', '操场', '运动场'], nodes: ['field'] }],
  schedules: [{ id: 'dinner', minute: 17 * 60, tag: '食堂上新' }, { id: 'sunset', minute: 18 * 60, tag: '校园晚霞' }],
}

const labNodes: NodeSeed[] = [
  node('zone-root', null, 1, '主区域', 0, 0, true),
  node('room-main', 'zone-root', 2, '中心房间', 20, 14, false, ['水壶', '木桌']),
  node('room-side', 'zone-root', 2, '侧室', 42, 18, false, ['书架']),
]

export const perceptionLabFixture: Cartridge = {
  id: 'perception-lab',
  title: '视角隔离测试包',
  description: '用于零设备视角隔离与意图冲突结算的测试夹具。',
  player: 'self',
  timezone: 'Asia/Shanghai',
  startAt,
  nodes: labNodes,
  edges: connect(labNodes, [...parentLinks(labNodes), ['room-main', 'room-side']]),
  actors: [
    { id: 'self', name: '观测者', height: 172, node: 'room-main', persona: '主视角角色。' },
    { id: 'companion', name: '同伴甲', height: 170, node: 'room-main', persona: '熟悉中心房间日常事务的常驻角色。' },
    { id: 'visitor', name: '访客乙', height: 178, node: 'room-main', persona: '临时到访的角色，言行谨慎。' },
  ],
  devices: [],
  friends: [],
  channels: [],
  posts: [],
  schedules: [],
  facts: [
    {
      id: 'memo-note',
      truth: '访客乙口袋里的便签写着明日碰面地点。',
      views: {
        visitor: '访客乙口袋里的便签写着明日碰面地点。',
        self: '访客乙始终留意着口袋里的便签。',
      },
    },
  ],
  lore: [
    { id: 'room-kettle', text: '中心房间木桌上常备热水。', keywords: ['水', '木桌'], nodes: ['room-main'] },
  ],
}

export function campusDailyPackage() {
  return buildCartridgePackage(campusDailyFixture)
}

export function perceptionLabPackage() {
  return buildCartridgePackage(perceptionLabFixture)
}
