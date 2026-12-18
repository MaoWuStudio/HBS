// SPDX-License-Identifier: MPL-2.0
import type { InstructionPredictionRequest } from '@shared/agents/instructionPrediction'
import type { EffectivePredictionSettings } from '@shared/agents/predictionPolicy'
import { getDb } from '../persistence/database/app-database'
import { searchSessionText } from '../persistence/session-discovery'
import { readCurrentHandoff, readHandoffSource } from '../chat/context/handoff-evidence'
import { WorkspaceGitReviewService } from '../workspace/git/workspace-git-review-service'
import { currentEnvironment } from './prediction-environment'
import { compactEvidence, type readPredictionEvidence } from './prediction-evidence'
import { readPredictionWorkspaceSummary } from './prediction-location'

const topic = /截图|视觉|布局|验收|测试|压缩|交接|决定|提交|分支|同步|设计|bug|review|git|layout|test|UI|MCP|[A-Za-z_][\w-]*\.[A-Za-z]+/iu

/** Search only the active lineage. Yield between pages and retain the most recent matching context. */
async function earlierExcerpts(sessionId: string, match: string, eligible: Set<string>, width: number,
  signal: AbortSignal, current: () => boolean) {
  const excerpts: string[] = []
  let size = 0
  let cursor: { sessionId: string; sequence: number } | undefined
  do {
    if (cursor) await new Promise<void>(resolve => setImmediate(resolve))
    signal.throwIfAborted()
    if (!current()) throw new Error('prediction_stale')
    const db = getDb()
    const page = db.transaction(() => searchSessionText(db, { sessionIds: [sessionId], query: match, cursor })).deferred()
    for (const hit of page.hits) {
      if (!eligible.has(hit.messageId)) continue
      excerpts.push(hit.excerpt)
      size += hit.excerpt.length
      while (excerpts.length > 1 && size - excerpts[0].length >= width) size -= excerpts.shift()!.length
    }
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return excerpts
}

export async function reviewPredictionContext(request: InstructionPredictionRequest, settings: EffectivePredictionSettings,
  evidence: ReturnType<typeof readPredictionEvidence>, workspacePath: string | null, signal: AbortSignal, width: number) {
  const sessionId = request.sessionId!
  const sources: string[] = []
  const blocks: Record<string, unknown> = {}
  const question = request.draftText || [...evidence.messages].reverse().find(item => item.role === 'user')?.content || ''
  const review = request.review ?? settings.reviewMode
  if (settings.environmentMode === 'prediction') {
    const { facts, reason } = currentEnvironment(request, evidence)
    if (reason) {
      blocks.context = reason
      sources.push(reason)
    }
    const clocks = facts.filter(item => item.kind === 'clock' || item.kind === 'elapsed')
    if (clocks.length) {
      blocks.time = clocks.map(({ source, value }) => ({ source, value }))
      sources.push(...clocks.map(item => item.source))
    }
    if (review !== 'quick' && workspacePath && /git|提交|远端|同步|分支|推送|仓库/iu.test(question)) {
      const tracking = await readPredictionWorkspaceSummary(workspacePath, sessionId, signal, async root => {
        if (!root) return ''
        try {
          const { upstream, ahead, behind } = await new WorkspaceGitReviewService().getSyncState(root)
          return upstream && ahead !== null && behind !== null
            ? '本机跟踪分支快照，领先 ' + ahead + '，落后 ' + behind + '，未联网核验。' : ''
        } catch { return '' }
      })
      if (tracking) blocks.tracking = tracking
      sources.push(tracking || '无本机跟踪分支资料，远端状态未知')
    }
  }
  let validate = () => {}
  if (review !== 'quick' && settings.environmentMode === 'prediction') {
    const handoff = readCurrentHandoff(sessionId)
    if (handoff) {
      // An unchanged handoff is already in the checkpoint projection or full request prefix.
      if (handoff.text.trim() !== evidence.summary?.trim()) blocks.handoff = compactEvidence(handoff.text, width)
      sources.push('本机会话交接 · 版本 ' + handoff.version + ' · 覆盖 ' + handoff.sourceMessageCount + ' 条')
      validate = () => {
        const latest = readCurrentHandoff(sessionId)
        if (latest?.operationId !== handoff.operationId || latest.version !== handoff.version) throw new Error('prediction_stale')
      }
    }
    const match = question.match(topic)?.[0]
    const source = match && readHandoffSource(sessionId)
    if (match && source) {
      const current = new Set(source.ids.slice(source.start))
      for (const row of evidence.messages) current.delete(row.id)
      const hits = current.size ? await earlierExcerpts(sessionId, match, current, width, signal, evidence.current) : []
      if (hits.length) {
        blocks.earlier = compactEvidence(hits.join('\n'), width)
        sources.push('本会话正文检索 · ' + match + ' · 近期相关摘录')
      }
    }
    if (review === 'deep') {
      blocks.review = '复核遗漏。区分已验证结果、用户偏好、附件中可见现象和待核实的推测。保留否定与授权边界，已完成工作不重复建议。'
      sources.push('深入复核 · 仅选定材料')
    }
  }
  signal.throwIfAborted()
  return { sources, validate, data: Object.keys(blocks).length ? JSON.stringify(blocks) : '' }
}
