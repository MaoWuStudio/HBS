// SPDX-License-Identifier: MPL-2.0
import { lstat, realpath, open, mkdir } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'

export function component(value: unknown) {
  const name = z.string().min(1).parse(value)
  if (
    /[<>:"/\\|?*\u0000-\u001f]/u.test(name) ||
    name === '.' ||
    name === '..' ||
    /[. ]$/u.test(name) ||
    /^(con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)
  )
    throw Error('无效的文件名')
  return name
}
const absolute = z.string().refine(isAbsolute, '宿主路径必须是绝对路径')
const lease = z.object({
  leaseId: z.string(),
  path: absolute,
  name: z.string(),
  size: z.int().nonnegative(),
  mtimeMs: z.number().optional(),
  mimeType: z.string().optional(),
})
const project = z.object({ id: z.string(), slotIds: z.array(z.string()), roots: z.array(absolute) })
const slots = z.object({ slotIds: z.array(z.string()), projects: z.array(project) })
const legacySlots = z.array(
  z.object({ slotId: z.string(), activeProjectId: z.string().nullable(), roots: z.array(absolute) }),
)
const meta = z.object({
  hbsFileLeases: lease.array().default([]),
  hbsWorkspaceSlots: z.union([slots, legacySlots]).optional(),
})
export function requestGrants(raw: unknown) {
  const m = meta.parse(raw ?? {})
  const source = m.hbsWorkspaceSlots
  const entries = Array.isArray(source)
    ? source.flatMap((s) =>
        s.slotId === 'video.studio' && s.activeProjectId ? [{ id: s.activeProjectId, roots: s.roots }] : [],
      )
    : source?.slotIds.includes('video.studio')
      ? source.projects.filter((p) => p.slotIds.includes('video.studio'))
      : []
  return { leases: m.hbsFileLeases, projects: entries }
}
export type Grants = ReturnType<typeof requestGrants>
export async function openLease(grants: Grants, leaseId: string) {
  const rows = grants.leases.filter((l) => l.leaseId === leaseId)
  if (rows.length !== 1) throw Error('缺少有效的宿主文件租约')
  const entry = rows[0]!
  const before = await lstat(entry.path)
  if (!before.isFile()) throw Error('租约对象不是普通文件')
  const handle = await open(entry.path, 'r')
  try {
    const verify = async () => {
      const now = await handle.stat()
      if (
        now.dev !== before.dev ||
        now.ino !== before.ino ||
        now.size !== entry.size ||
        now.mtimeMs !== before.mtimeMs ||
        (entry.mtimeMs !== undefined && Math.trunc(now.mtimeMs) !== Math.trunc(entry.mtimeMs))
      )
        throw Error('租约文件已变更')
    }
    await verify()
    return { entry, handle, verify }
  } catch (error) {
    await handle.close()
    throw error
  }
}

// Resolve each component before descent. Reject links in writable/imported workspace subtrees.
export async function below(root: string, parts: string[], create = false) {
  const anchor = await realpath(root)
  if (relative(root, anchor) !== '') throw Error('授权的根目录已变更')
  let current = anchor
  for (const part of parts) {
    current = join(current, component(part))
    if (create)
      await mkdir(current).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e
      })
    if ((await lstat(current)).isSymbolicLink()) throw Error('工作区路径包含链接')
    const actual = await realpath(current)
    const rel = relative(anchor, actual)
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('路径超出工作区')
    current = actual
  }
  return current
}
