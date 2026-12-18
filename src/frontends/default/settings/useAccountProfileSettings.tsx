// SPDX-License-Identifier: MPL-2.0
import { Check, ChevronRight, Pencil, UserRound, X } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { DEFAULT_LOCAL_PROFILE_NAME, PROFILE_AVATAR_MAX_EDGE, isProfileEmail, type ProductAccountBootstrap } from '@shared/app/productBootstrap'
import { AccountCredits } from './AccountCredits'
import { bootstrapRead, useSettingsRead } from './settingsReads'
import { useSettingsDraft } from './settingsSectionDrafts'
import type { SettingsSectionForm, SettingsSectionModel } from './settingsSectionForm'
import './AccountProfileSettings.css'

type TextField = 'localProfileName' | 'localProfileUsername' | 'localProfileEmail'
type ProfilePatch = Partial<Pick<ProductAccountBootstrap, TextField | 'localProfileAvatar'>>

// Store only a square thumbnail in the local bootstrap, never the original file or its metadata.
async function avatarThumbnail(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file)
  try {
    const side = Math.min(bitmap.width, bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = Math.min(side, PROFILE_AVATAR_MAX_EDGE)
    const context = canvas.getContext('2d')
    if (!context || !side) throw new Error('invalid_avatar')
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/webp', 0.9)
  } finally {
    bitmap.close()
  }
}

export function useAccountProfileSettings({ uiText, setError }: SettingsSectionForm): SettingsSectionModel {
  const { value, save } = useSettingsRead(bootstrapRead, setError)
  const navigate = useNavigate()
  const picker = useRef<HTMLInputElement>(null)
  const triggers = useRef<Partial<Record<TextField, HTMLButtonElement | null>>>({})
  const [draft, setDraft] = useSettingsDraft<{ key: TextField; text: string } | null>('account.edit', null)
  const [busy, setBusy] = useSettingsDraft<boolean>('account.saving', false)
  const [failure, setFailure] = useSettingsDraft<string>('account.error', '')
  const previousField = useRef(draft?.key)
  useLayoutEffect(() => {
    if (!draft && previousField.current && document.activeElement === document.body) {
      triggers.current[previousField.current]?.focus()
    }
    previousField.current = draft?.key
  }, [draft])
  const account = value?.account
  if (!account) return { blocks: [] }
  const name = account.localProfileName === DEFAULT_LOCAL_PROFILE_NAME ? '' : account.localProfileName
  const email = account.localProfileEmail
  const credits = account.mode === 'cloud' && account.authStatus === 'signed_in'
    && value.accountCredits?.userId && value.accountCredits.userId === account.cloudIdentity?.userId
    ? value.accountCredits.grants : undefined

  async function commit(change: ProfilePatch | File) {
    if (busy) return
    setBusy(true)
    setFailure('')
    try {
      const bridge = window.workbench
      let patch: ProfilePatch
      if (change instanceof File) {
        try {
          patch = { localProfileAvatar: await avatarThumbnail(change) }
        } catch {
          setFailure(uiText('无法读取这张图片，请选择其他图片。'))
          return
        }
      } else patch = change
      if (bridge !== window.workbench) return
      await save(host => host.updateProductBootstrap({ account: patch }))
      setDraft(null)
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const field = (key: TextField, label: string, desc: string) => {
    const current = key === 'localProfileName' ? name : account[key] ?? ''
    const isEmail = key === 'localProfileEmail'
    const display = key === 'localProfileUsername' && current ? `@${current}` : current
    const editing = draft?.key === key
    const cancel = () => { setDraft(null); setFailure('') }
    const submit = () => {
      if (!editing || busy) return
      const text = draft.text.trim()
      if (isEmail && text && !isProfileEmail(text)) {
        setFailure(uiText('请输入有效的邮箱地址。'))
        return
      }
      if (text === current) cancel()
      else void commit({ [key]: text })
    }
    return {
      settingKey: `account.${key}`, label, desc, isRO: true,
      roValue: editing ? (
        <span className="hbs-profile-controls">
          <span className="hbs-profile-input">
            {key === 'localProfileUsername' && <span aria-hidden="true">@</span>}
            <input autoFocus aria-label={label} value={draft.text} disabled={busy}
              type={isEmail ? 'email' : 'text'} autoComplete={isEmail ? 'email' : 'off'}
              placeholder={isEmail ? 'name@example.com' : undefined}
              aria-invalid={isEmail && !!failure && !!draft.text.trim() && !isProfileEmail(draft.text.trim())}
              onChange={event => {
                const text = event.currentTarget.value
                if (failure) setFailure('')
                setDraft({ key, text: key === 'localProfileUsername' ? text.replace(/^[\s@]+/u, '') : text })
              }}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') { event.preventDefault(); submit() }
                if (event.key === 'Escape') { event.stopPropagation(); cancel() }
              }} />
          </span>
          <button type="button" className="hbs-profile-save" aria-label={uiText('保存')} data-hbs-tooltip={uiText('保存')} onClick={submit} disabled={busy}><Check size={15} /></button>
          <button type="button" aria-label={uiText('取消')} data-hbs-tooltip={uiText('取消')} onClick={cancel} disabled={busy}><X size={15} /></button>
        </span>
      ) : (
        <button type="button" className="hbs-profile-edit" disabled={!!draft || busy}
          ref={button => { triggers.current[key] = button }}
          aria-label={uiText('编辑{{field}}', { field: label })} title={display || label}
          onClick={() => { setFailure(''); setDraft({ key, text: current }) }}>
          <bdi>{display || uiText('未设置')}</bdi>
          {isEmail && current && <span className="hbs-profile-unverified">{uiText('未验证')}</span>}
          <Pencil size={14} aria-hidden="true" />
        </button>
      ),
    }
  }
  const avatar = account.localProfileAvatar
  const initial = Array.from(name.trim())[0]
  return {
    blocks: [
      { isCard: true, rows: [
        {
          settingKey: 'account.localProfileAvatar',
          label: <span className="hbs-profile-avatar">
            <span aria-hidden="true">{avatar ? <img src={avatar} alt="" /> : initial || <UserRound size={26} />}</span>
            {uiText('头像')}
          </span>,
          isRO: true,
          roValue: <span className="hbs-profile-controls">
            <input hidden type="file" ref={picker} accept="image/*" aria-label={uiText('选择头像')} onChange={event => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void commit(file)
            }} />
            {avatar && <button type="button" disabled={!!draft || busy} onClick={() => void commit({ localProfileAvatar: null })}>{uiText('移除头像')}</button>}
            <button type="button" className="hbs-profile-choose" disabled={!!draft || busy} onClick={() => picker.current?.click()}>
              {avatar ? uiText('更换头像') : uiText('选择头像')}
            </button>
          </span>,
        },
        field('localProfileName', uiText('姓名'), uiText('你在 HBS 中显示的名字')),
        field('localProfileUsername', uiText('用户名'), uiText('以 @ 开头的个人标识')),
        field('localProfileEmail', uiText('绑定邮箱'), email ? uiText('地址已保存在本机，尚未绑定账号') : uiText('用于绑定 HBS 账号的邮箱地址')),
      ] },
      ...(failure ? [{ isNote: true, note: <span role="alert">{failure}</span>, noteBg: 'var(--warning-soft)' }] : []),
      { compactTop: true, content: <div className="hbs-profile-footer">
        <span role="status">{busy ? uiText('正在保存…') : uiText('个人资料仅保存在本机')}</span>
        <button type="button" onClick={() => navigate('/settings?section=conversation#userProfile.name')}>
          {uiText('设置 AI 称呼与回复偏好')}<ChevronRight size={13} aria-hidden="true" />
        </button>
      </div> },
      { content: <AccountCredits key={credits ? value.accountCredits?.userId : 'local'} grants={credits} /> },
    ],
  }
}
