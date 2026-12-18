// SPDX-License-Identifier: MPL-2.0
import { exportRevision, pickMatchingLease, resolveExport } from '../managedMedia.ts'
import type { VideoStudioBridge } from '../bridge.ts'
import { el, formatDurationShortUs, formatTimecodeUs, openModalDialog, svgIcon } from '../dom.ts'
import { subscribeVideoStudioLocale, t } from '../i18n.ts'
import type {
  CreatorDraftProposalInput,
  StudioAsyncJob,
  StudioCompiledTimeline,
  StudioEditIntent,
  StudioProjectDetail,
} from '../types'

export interface ExportModalDeps {
  readonly bridge: VideoStudioBridge
  readonly project: StudioProjectDetail
  readonly intent: StudioEditIntent
  readonly compiled: StudioCompiledTimeline | null
  readonly jobs: readonly StudioAsyncJob[]
  readonly onAuditionSeam: (seamTimeUs: number) => void
  readonly onWidenTightSeam: (seamId: string, deltaUs: number) => Promise<void>
  readonly onCaptureCoverFrame: () => Promise<string | null>
  readonly onDeliverReceiptToSideDraft: (text: string) => Promise<void>
  readonly onRefreshJobs: () => Promise<readonly StudioAsyncJob[]>
  readonly onToast: (message: string) => void
}

type CreatorPlatformId = 'bilibili' | 'douyin' | 'xiaohongshu' | 'wechat_channels' | 'youtube'

export type ExportModalDialog = HTMLDialogElement & {
  refreshLocale: () => void
}

function getCreatorPlatformOptions(): ReadonlyArray<{ readonly id: CreatorPlatformId; readonly label: string }> {
  return [
    { id: 'bilibili', label: t('B 站') },
    { id: 'douyin', label: t('抖音') },
    { id: 'xiaohongshu', label: t('小红书') },
    { id: 'wechat_channels', label: t('微信视频号') },
    { id: 'youtube', label: 'YouTube' },
  ]
}

export function openExportAndQcModal(deps: ExportModalDeps): ExportModalDialog {
  let activeTab: 'mp4' | 'jianying' | 'creator' = 'mp4'
  let exportTitle = deps.project.title
  let subtitleMode: 'burn' | 'track' = 'burn'
  let smartRender = true
  let platformId: CreatorPlatformId = 'bilibili'
  let description = ''
  let tagsText = t('视频创作, 鸿宝书')
  let tagsEdited = false
  let coverPreviews: string[] = []
  let selectedCoverIdx = 0
  let currentJobs: readonly StudioAsyncJob[] = deps.jobs
  let lastJianyingResult: Record<string, unknown> | null = null
  let lastCompletedMp4JobId: string | null =
    deps.jobs.find(j => j.kind === 'start_mp4_export_job' && j.status === 'completed')?.jobId ?? null
  let busy = false
  let pollTimer: ReturnType<typeof setInterval> | undefined

  const body = el('div', { className: 'vs-export-modal' })

  const startPollingIfNeeded = () => {
    clearInterval(pollTimer)
    const hasActive = currentJobs.some(j => j.status === 'running' || j.status === 'queued')
    if (!hasActive) return
    pollTimer = setInterval(() => {
      void deps.onRefreshJobs().then(next => {
        currentJobs = next
        const completed = [...next].reverse().find(j => j.kind === 'start_mp4_export_job' && j.status === 'completed')
        if (completed) lastCompletedMp4JobId = completed.jobId
        render()
        if (!next.some(j => j.status === 'running' || j.status === 'queued')) {
          clearInterval(pollTimer)
        }
      })
    }, 1000)
  }

  const renderQcStrip = (): HTMLElement => {
    const tightWarnings = (deps.compiled?.warnings ?? []).filter(w => w.code === 'tight_speech_guard')
    const seamCount = deps.compiled?.seams.length ?? 0

    const reelBtn = el(
      'button',
      { type: 'button', className: 'btn btn-sm btn-secondary', disabled: busy || seamCount === 0 },
      svgIcon('headphones', 12),
      t('生成接缝试听串'),
    )
    reelBtn.onclick = () => {
      busy = true
      render()
      void deps.bridge
        .callVideoEngine('video_deliver', 'build_seam_audition_plan', {
          projectId: deps.project.projectId,
          title: exportTitle,
        })
        .then(async () => {
          deps.onToast(t('已启动全片接缝试听串任务（完成后可推送至制片会话）'))
          currentJobs = await deps.onRefreshJobs()
          startPollingIfNeeded()
        })
        .catch(err => deps.onToast(err instanceof Error ? err.message : String(err)))
        .finally(() => {
          busy = false
          render()
        })
    }

    const head = el(
      'div',
      { className: 'vs-qc-head' },
      el(
        'span',
        { className: 'vs-qc-title' },
        tightWarnings.length > 0
          ? t('接缝快检：发现 {{count}} 处紧凑语音保护区', { count: tightWarnings.length })
          : t('接缝快检：{{count}} 处切口均满足语音保护区', { count: seamCount }),
      ),
      reelBtn,
    )

    const list = el('div', { className: 'vs-qc-list' })
    for (const warn of tightWarnings) {
      const seam = deps.compiled?.seams.find(s => s.seamId === warn.seamId)
      const timeUs = warn.outputTimeUs ?? seam?.outputTimeUs ?? 0
      const marginMs = warn.actualMarginUs !== undefined ? Math.round(warn.actualMarginUs / 1000) : 0

      const listenBtn = el('button', { type: 'button', className: 'btn btn-sm btn-ghost' }, svgIcon('headphones', 11), t('试听'))
      listenBtn.onclick = () => deps.onAuditionSeam(timeUs)

      const widenBtn = el('button', { type: 'button', className: 'btn btn-sm btn-secondary', disabled: !warn.seamId || busy }, t('+80ms 放宽'))
      widenBtn.onclick = () => {
        if (!warn.seamId) return
        busy = true
        render()
        void deps.onWidenTightSeam(warn.seamId, 80_000).finally(() => {
          busy = false
          render()
        })
      }

      list.append(
        el(
          'div',
          { className: 'vs-qc-row' },
          el('span', { className: 'pill pill-warning mono' }, formatTimecodeUs(timeUs)),
          el('span', { className: 'vs-qc-msg' }, warn.message || t('余量偏紧（{{ms}}ms）', { ms: marginMs })),
          listenBtn,
          widenBtn,
        ),
      )
    }

    return el('div', { className: `vs-qc-strip${tightWarnings.length ? ' has-warnings' : ''}` }, head, tightWarnings.length ? list : null)
  }

  const renderMp4Tab = (): HTMLElement => {
    const titleInput = el('input', {
      type: 'text',
      className: 'vs-input',
      value: exportTitle,
      'aria-label': t('导出文件名'),
    })
    titleInput.oninput = () => {
      exportTitle = titleInput.value
    }

    const subSelect = el(
      'select',
      { className: 'vs-select', 'aria-label': t('字幕导出方式') },
      el('option', { value: 'burn', selected: subtitleMode === 'burn' }, t('硬字幕烧录（平台兼容优先）')),
      el('option', { value: 'track', selected: subtitleMode === 'track' }, t('软字幕轨（保留可选开关）')),
    )
    subSelect.onchange = () => {
      subtitleMode = subSelect.value as 'burn' | 'track'
    }

    const smartCheckbox = el('input', { type: 'checkbox', checked: smartRender })
    smartCheckbox.onchange = () => {
      smartRender = smartCheckbox.checked
    }

    const startBtn = el(
      'button',
      { type: 'button', className: 'btn btn-primary', disabled: busy },
      svgIcon('download', 13),
      t('开始导出 Faststart MP4'),
    )
    startBtn.onclick = () => {
      busy = true
      render()
      void deps.bridge
        .callVideoEngine('video_deliver', 'start_mp4_export_job', {
          projectId: deps.project.projectId,
          title: exportTitle.trim() || deps.project.title,
          subtitleMode,
          smartRender,
        })
        .then(async () => {
          deps.onToast(t('已提交脱离式 MP4 导出任务（切换页面不会中断）'))
          currentJobs = await deps.onRefreshJobs()
          startPollingIfNeeded()
        })
        .catch(err => deps.onToast(err instanceof Error ? err.message : String(err)))
        .finally(() => {
          busy = false
          render()
        })
    }

    const mp4Jobs = [...currentJobs]
      .filter(j => j.kind === 'start_mp4_export_job' || j.kind === 'build_seam_audition_plan')
      .reverse()
      .slice(0, 3)

    const jobsBox = el('div', { className: 'vs-export-jobs' })
    for (const job of mp4Jobs) {
      const cancelBtn =
        job.status === 'running' || job.status === 'queued'
          ? el('button', { type: 'button', className: 'btn btn-sm btn-danger' }, t('取消'))
          : null
      if (cancelBtn) {
        cancelBtn.onclick = () => {
          void deps.bridge
            .callVideoEngine('video_workspace', 'cancel_job', { projectId: deps.project.projectId, jobId: job.jobId })
            .then(() => deps.onRefreshJobs())
            .then(next => {
              currentJobs = next
              render()
            })
        }
      }

      const action = (label: string, actionType: 'location' | 'deliver' | 'pick') => {
        // A completed seam analysis can have no cuts and therefore no media to deliver.
        if (job.status !== 'completed' || !job.result || typeof job.result !== 'object'
          || !('artifact' in job.result) || !deps.bridge.hasConversationDrafts()) return null
        const button = el('button', { type: 'button', className: 'btn btn-sm btn-secondary' }, label)
        button.onclick = () => {
          const deliver = async () => {
            const media = await resolveExport(deps.bridge, deps.project.projectId, job.jobId)
            if (actionType === 'deliver') {
              if (!media.revision || media.revision !== exportRevision(job)) throw Error(t('素材不可用，请重新导入。'))
              const name = media.name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').replace(/\.{2,}/gu, '_').replace(/^\.|[. ]+$/gu, '_')
              await deps.bridge.attachMediaExport({ url: media.url, name, byteLength: media.byteLength, revision: media.revision })
              deps.onToast(t('已添加到侧栏草稿，发送后可在会话中播放。'))
              return
            }
            if (actionType === 'pick') {
              const lease = await pickMatchingLease(deps.bridge, media.url)
              if (!lease) return
              await deps.bridge.attachReviewLease(lease.leaseId)
              deps.onToast(t('已添加到侧栏草稿，右键附件可选择复核方式。'))
              return
            }
            if (deps.bridge.hasMediaPreview()) {
              await deps.bridge.openMediaPreview({ items: [{
                id: job.jobId, name: media.name, mimeType: media.mimeType, byteLength: media.byteLength,
                ...(media.markers ? { markers: media.markers } : {}),
                ...(media.durationSec !== undefined ? { durationSec: media.durationSec } : {}),
                source: { kind: 'extension-url', url: media.url }, allowQuote: true,
              }] })
            }
            await deps.onDeliverReceiptToSideDraft(t('媒体定位：{{name}} · {{path}}（未附加原片）', { name: media.name, path: media.path }))
          }
          button.disabled = true
          void deliver().catch(error => deps.onToast(error instanceof Error ? error.message : String(error)))
            .finally(() => { button.disabled = false })
        }
        return button
      }
      const locationBtn = action(t('投递定位到侧栏草稿'), 'location')
      const deliverBtn = deps.bridge.hasMediaPreview() && exportRevision(job)
        ? action(job.kind === 'build_seam_audition_plan' ? t('投递试听到侧栏草稿') : t('投递成片到侧栏草稿'), 'deliver') : null
      const attachBtn = deps.bridge.hasFileLeases() ? action(t('选择原件并添加附件…'), 'pick') : null

      const fill = el('span', { className: 'vs-progress-fill' })
      fill.style.width = `${Math.round(job.progressPct)}%`
      jobsBox.append(
        el(
          'div',
          { className: 'vs-job-row' },
          el(
            'div',
            { className: 'vs-job-head' },
            el('span', { className: 'vs-job-kind' }, job.kind === 'build_seam_audition_plan' ? t('接缝试听串') : t('Faststart MP4 导出')),
            el('span', { className: 'pill mono' }, `${job.status} · ${Math.round(job.progressPct)}%`),
            cancelBtn,
            deliverBtn,
            locationBtn,
            attachBtn,
          ),
          el('div', { className: 'vs-progress-track' }, fill),
          el('div', { className: 'muted vs-job-stage' }, job.errorMessage || job.stageText || t('排队中')),
        ),
      )
    }

    return el(
      'div',
      { className: 'vs-export-panel' },
      el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, t('成片标题')), titleInput),
      el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, t('花字与字幕策略')), subSelect),
      el('label', { className: 'vs-checkbox-row' }, smartCheckbox, el('span', null, t('启用关键帧 GOP Smart Render（未改动区间直拷贝加速）'))),
      el(
        'div',
        { className: 'vs-export-summary muted mono' },
        t('响度目标 -16 LUFS · BGM 自动闪避 -12 dB · 输出时长 {{duration}}', {
          duration: formatDurationShortUs(deps.compiled?.totalDurationUs ?? 0),
        }),
      ),
      el('div', { className: 'vs-actions' }, startBtn),
      jobsBox,
    )
  }

  const renderJianyingTab = (): HTMLElement => {
    const titleInput = el('input', {
      type: 'text',
      className: 'vs-input',
      value: exportTitle,
      'aria-label': t('剪映草稿名称'),
    })
    titleInput.oninput = () => {
      exportTitle = titleInput.value
    }

    const exportBtn = el(
      'button',
      { type: 'button', className: 'btn btn-primary', disabled: busy },
      svgIcon('folder', 13),
      t('导出剪映 5.9–10.8 明文草稿'),
    )
    exportBtn.onclick = () => {
      busy = true
      render()
      void deps.bridge
        .callVideoEngine<StudioAsyncJob>('video_deliver', 'export_jianying_draft', {
          projectId: deps.project.projectId,
          title: exportTitle.trim() || deps.project.title,
        })
        .then(async job => {
          deps.onToast(t('已启动剪映明文草稿导出（全新 UUIDv4 + 零 VIP 花字）'))
          for (let i = 0; i < 20; i++) {
            const latest = await deps.bridge.callVideoEngine<StudioAsyncJob>('video_workspace', 'get_job', {
              projectId: deps.project.projectId,
              jobId: job.jobId,
            })
            if (latest.status === 'completed') {
              lastJianyingResult = (latest.result as Record<string, unknown>) ?? null
              deps.onToast(t('剪映专业版明文草稿导出完成'))
              break
            }
            if (latest.status === 'failed' || latest.status === 'cancelled') {
              throw new Error(latest.errorMessage || t('剪映草稿导出失败'))
            }
            await new Promise(resolve => setTimeout(resolve, 250))
          }
          currentJobs = await deps.onRefreshJobs()
        })
        .catch(err => deps.onToast(err instanceof Error ? err.message : String(err)))
        .finally(() => {
          busy = false
          render()
        })
    }

    const receipt = lastJianyingResult
      ? el(
          'div',
          { className: 'vs-receipt-box mono' },
          el('div', null, `draftId: ${String(lastJianyingResult.draftId ?? '-')}`),
          el('div', null, t('目录: {{dir}}', { dir: String(lastJianyingResult.draftDir ?? '-') })),
          el('div', null, t('校验：全新 UUIDv4 · 非 VIP 花字 · 5.9/10.8 双写蒙版')),
        )
      : null

    return el(
      'div',
      { className: 'vs-export-panel' },
      el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, t('草稿文件夹名称')), titleInput),
      el(
        'p',
        { className: 'vs-empty' },
        t('纯 TypeScript 生成明文 UTF-8 draft_content.json 与 draft_meta_info.json；9:16 双屏自动拆分双 VideoMaterial 与模糊衬底，副轨静音防重音。'),
      ),
      el('div', { className: 'vs-actions' }, exportBtn),
      receipt,
    )
  }

  const renderCreatorTab = (): HTMLElement => {
    const platformOptions = getCreatorPlatformOptions()
    const platSelect = el(
      'select',
      { className: 'vs-select', 'aria-label': t('创作者平台') },
      ...platformOptions.map(item => el('option', { value: item.id, selected: item.id === platformId }, item.label)),
    )
    platSelect.onchange = () => {
      platformId = platSelect.value as CreatorPlatformId
    }

    const titleInput = el('input', { type: 'text', className: 'vs-input', value: exportTitle, 'aria-label': t('投稿标题') })
    titleInput.oninput = () => {
      exportTitle = titleInput.value
    }

    const descInput = el('textarea', {
      className: 'vs-textarea',
      rows: 3,
      placeholder: t('简介与自动章节（默认附带时间线章节）'),
      'aria-label': t('视频简介'),
    })
    descInput.value = description
    descInput.oninput = () => {
      description = descInput.value
    }

    const tagsInput = el('input', { type: 'text', className: 'vs-input', value: tagsText, 'aria-label': t('标签') })
    tagsInput.oninput = () => {
      tagsEdited = true
      tagsText = tagsInput.value
    }

    const captureCoverBtn = el(
      'button',
      { type: 'button', className: 'btn btn-sm btn-secondary', disabled: coverPreviews.length >= 3 },
      svgIcon('camera', 12),
      t('抓取当前画面作封面候选 ({{count}}/3)', { count: coverPreviews.length }),
    )
    captureCoverBtn.onclick = () => {
      void deps.onCaptureCoverFrame().then(url => {
        if (!url) {
          deps.onToast(t('监视器尚未加载画面，暂无法抓取封面候选。'))
          return
        }
        coverPreviews = [...coverPreviews, url].slice(0, 3)
        selectedCoverIdx = coverPreviews.length - 1
        render()
      })
    }

    const coversRow = el('div', { className: 'vs-cover-row' })
    coverPreviews.forEach((src, idx) => {
      const card = el(
        'button',
        { type: 'button', className: `vs-cover-card${idx === selectedCoverIdx ? ' is-selected' : ''}` },
        el('img', { src, alt: t('封面候选 {{index}}', { index: idx + 1 }) }),
        el('span', { className: 'vs-cover-badge' }, t('候选 {{index}}', { index: idx + 1 })),
      )
      card.onclick = () => {
        selectedCoverIdx = idx
        render()
      }
      coversRow.append(card)
    })

    const submitProposalBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-primary',
        disabled: busy || !deps.bridge.hasActionProposals(),
      },
      svgIcon('send', 13),
      t('提交创作者草稿箱动作提案'),
    )
    submitProposalBtn.onclick = () => {
      busy = true
      render()
      const platformLabel = getCreatorPlatformOptions().find(item => item.id === platformId)?.label ?? platformId
      const tags = tagsText
        .split(/[,，\s]+/u)
        .map(s => s.trim())
        .filter(Boolean)
      const chaptersText = deps.intent.chapters
        .map(ch => `${formatTimecodeUs(ch.startUs, false)} ${ch.title}`)
        .join('\n')
      const fullDesc = [description.trim(), chaptersText ? `${t('章节：')}\n${chaptersText}` : ''].filter(Boolean).join('\n\n')

      const run = async () => {
        let proposal: CreatorDraftProposalInput
        if (lastCompletedMp4JobId) {
          proposal = await deps.bridge.callVideoEngine<CreatorDraftProposalInput>(
            'video_deliver',
            'build_creator_draft_proposal',
            {
              projectId: deps.project.projectId,
              title: exportTitle.trim() || deps.project.title,
              description: fullDesc,
              platform: platformLabel,
              tags,
              jobId: lastCompletedMp4JobId,
            },
          )
        } else {
          proposal = {
            type: 'action-proposals:create',
            title: t('送至创作者草稿箱'),
            summary: t('{{platform}} · {{title}}（仅保存草稿箱，严禁自动公开发布）', {
              platform: platformLabel,
              title: exportTitle.trim() || deps.project.title,
            }),
            actionLabel: t('创建平台草稿'),
            payload: {
              kind: 'creator-draft',
              projectId: deps.project.projectId,
              platform: platformLabel,
              tags,
              draftOnly: true,
              forbidAutoPublish: true,
              coverIndex: selectedCoverIdx,
              chapters: deps.intent.chapters.map(c => ({ chapterId: c.chapterId, title: c.title, startUs: c.startUs })),
            },
            editableDraft: {
              subject: exportTitle.trim() || deps.project.title,
              body: fullDesc,
              fields: [{ key: 'tags', label: t('标签'), value: tags.join(', ') }],
            },
          }
        }
        await deps.bridge.proposeCreatorDraft(proposal)
        deps.onToast(t('已提交「{{platform}}」草稿箱动作提案，请前往宿主审批卡片确认。', { platform: platformLabel }))
      }

      void run()
        .catch(err => deps.onToast(err instanceof Error ? err.message : String(err)))
        .finally(() => {
          busy = false
          render()
        })
    }

    return el(
      'div',
      { className: 'vs-export-panel' },
      el('div', { className: 'vs-safety-banner' }, svgIcon('warning', 14), el('span', null, t('安全边界：仅填表保存至平台草稿箱，遇到登录或验证码立即交还用户，严禁自动点击公开发布。'))),
      el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, t('目标平台')), platSelect),
      el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, t('投稿标题')), titleInput),
      el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, t('简介与章节')), descInput),
      el('label', { className: 'vs-field' }, el('span', { className: 'vs-field-label' }, t('标签（逗号分隔）')), tagsInput),
      el('div', { className: 'vs-actions' }, captureCoverBtn),
      coverPreviews.length ? coversRow : null,
      el('div', { className: 'vs-actions' }, submitProposalBtn),
    )
  }

  const render = () => {
    const tabSpecs: Array<{ id: typeof activeTab; label: string }> = [
      { id: 'mp4', label: t('快启 MP4 成片') },
      { id: 'jianying', label: t('剪映草稿 (5.9–10.8)') },
      { id: 'creator', label: t('创作者草稿箱') },
    ]
    const tablist = el('div', { className: 'vs-tablist', role: 'tablist', 'aria-label': t('导出交付方式') })
    for (const tab of tabSpecs) {
      const btn = el(
        'button',
        {
          type: 'button',
          role: 'tab',
          className: 'vs-tab',
          'aria-selected': activeTab === tab.id ? 'true' : 'false',
        },
        tab.label,
      )
      btn.onclick = () => {
        activeTab = tab.id
        render()
      }
      tablist.append(btn)
    }

    const panelContent = activeTab === 'mp4' ? renderMp4Tab() : activeTab === 'jianying' ? renderJianyingTab() : renderCreatorTab()
    body.replaceChildren(renderQcStrip(), tablist, el('div', { role: 'tabpanel' }, panelContent))
  }

  let dialogEl: HTMLDialogElement | null = null
  const closeBtn = el('button', { type: 'button', className: 'btn btn-secondary' }, t('关闭'))
  const syncDialogChrome = () => {
    closeBtn.textContent = t('关闭')
    if (!dialogEl) return
    const headingEl = dialogEl.querySelector<HTMLElement>('.dialog-head h1')
    if (headingEl) headingEl.textContent = t('导出与接缝质检')
    const headCloseBtn = dialogEl.querySelector<HTMLButtonElement>('.dialog-head .btn-icon')
    if (headCloseBtn) {
      headCloseBtn.setAttribute('aria-label', t('关闭'))
      headCloseBtn.dataset.vsTip = t('关闭 (Esc)')
    }
  }
  const refreshLocale = () => {
    if (!tagsEdited) {
      tagsText = t('视频创作, 鸿宝书')
    }
    syncDialogChrome()
    render()
  }
  const unsubscribeLocale = subscribeVideoStudioLocale(() => {
    refreshLocale()
  })

  render()
  startPollingIfNeeded()

  const dlg = openModalDialog({
    title: t('导出与接缝质检'),
    body,
    widthPx: 560,
    actions: [closeBtn],
    onClose: () => {
      unsubscribeLocale()
      clearInterval(pollTimer)
      for (const url of coverPreviews) URL.revokeObjectURL(url)
    },
  }) as ExportModalDialog
  dialogEl = dlg
  dlg.refreshLocale = refreshLocale
  syncDialogChrome()
  closeBtn.onclick = () => dlg.close('close')
  return dlg
}
