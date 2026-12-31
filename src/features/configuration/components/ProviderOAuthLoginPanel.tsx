// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import type { useProviderOAuthLogin } from '@/hooks/useProviderOAuthLogin'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './ProviderOAuthLoginPanel.css'

export function ProviderOAuthLoginPanel({ login, onDeviceLogin, cancelInFooter }: {
  login: ReturnType<typeof useProviderOAuthLogin>
  onDeviceLogin: () => void
  cancelInFooter?: boolean
}) {
  const text = usePrototypeText()
  const [actionError, setActionError] = useState('')
  const notice = login.deviceCode
  const { copied, copy } = useCopyFeedback(notice?.userCode ?? '')
  useEffect(() => { setActionError('') }, [notice])
  if (!login.pending && !login.error && !login.status) return null
  return <section className="provider-oauth-login" aria-label={text('订阅登录进度')}>
    {login.error && <div role="alert" className="provider-oauth-login__error">
      {login.callbackUnavailable ? <><p>{text('浏览器登录无法接收本机授权回调，请改用设备码登录。')}</p><details><summary>{text('错误详情')}</summary><span>{login.error}</span></details></> : login.error}
    </div>}
    {login.callbackUnavailable && <button type="button" onClick={onDeviceLogin}>{text('改用设备码登录')}</button>}
    {login.pending && <>
      <p role="status">{text(notice ? '在授权网页输入此设备码，完成后将自动更新登录状态。' : login.method === 'device_code' ? '正在获取设备码…' : '请在系统浏览器完成登录')}</p>
      {notice && <>
        <div className="provider-oauth-login__code-row"><strong className="provider-oauth-login__code">{notice.userCode}</strong><button type="button" data-copied={copied ? '' : undefined} onClick={() => {
          setActionError(''); void copy(() => navigator.clipboard.writeText(notice.userCode)).catch(() => setActionError(text('复制失败，请手动复制设备码。')))
        }}>{copied && <Check size={14} aria-hidden="true" />}{text(copied ? '已复制' : '复制设备码')}</button></div>
        <button type="button" onClick={() => {
          void window.workbench.browserWorkbenchOpenExternalLink({ url: notice.verificationUriComplete ?? notice.verificationUri }).catch(() => setActionError(text('无法打开授权网页，请手动打开下方地址。')))
        }}>{text('打开授权网页')}</button>
        <span className="provider-oauth-login__url">{notice.verificationUri}</span>
        {notice.expiresAt !== undefined && <small>{text('设备码有效至 {{time}}', { time: new Date(notice.expiresAt).toLocaleTimeString() })}</small>}
        {notice.provider === 'openai-codex' && <small>{text('如提示未启用设备码登录，请检查 ChatGPT 安全设置或联系工作区管理员。')}</small>}
      </>}
      {actionError && <p role="alert" className="provider-oauth-login__error">{actionError}</p>}
      {!cancelInFooter && <div><button type="button" onClick={login.cancel}>{text('取消登录')}</button></div>}
    </>}
    {login.status && <p role="status">{text(login.status === 'expired' ? '设备码已过期，请重新发起登录。' : '已取消登录。')}</p>}
  </section>
}
