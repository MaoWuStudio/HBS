// SPDX-License-Identifier: MPL-2.0
/** Errors crossing secret-aware boundaries contain codes, never submitted values. */
const MESSAGES: Readonly<Record<string, string>> = {
  browser_os_auth_canceled: '已取消系统身份验证。',
  browser_os_auth_failed: '系统身份验证未完成，请重试。',
  browser_saved_data_encryption_unavailable: '本机加密不可用，资料尚未保存。',
  browser_saved_data_decryption_failed: '无法解密已保存的资料，请检查当前系统用户。',
  browser_saved_data_invalid: '保存的资料格式不正确，请检查输入。',
  browser_saved_data_unavailable: '这份资料无法读取或身份有冲突，原数据已保留。',
  browser_saved_data_not_found: '这份资料已被删除，请重新选择。',
  browser_saved_account_password_required: '请填写账号和密码。',
  browser_saved_card_number_required: '请填写银行卡号。',
  browser_billing_address_missing: '关联的账单地址已删除，请重新选择。',
  browser_autofill_fields_unavailable: '没有找到可填写的输入框。',
  browser_document_changed: '页面已变化，请重新识别当前表单。',
  browser_page_changed: '页面已变化，请重新识别当前表单。',
  browser_login_destination_changed: '登录表单的目标来源已变化，请在网站上手动完成。',
  browser_login_submit_needs_user: '请在登录页面继续操作；额外验证由你完成。',
  browser_private_login_failed: '私有登录未完成，可查看页面继续操作或取消请求。',
  browser_private_login_navigation_failed: '私有登录页面打开失败，请检查网址后重试。',
  browser_login_policy_denied: '当前账号规则不允许这次 AI 登录。',
  browser_login_request_withdrawn: '这次登录请求已撤回，不能继续旧操作。',
  browser_login_business_origin_not_authorized: '当前业务页面不在这个账号允许的来源中，请检查登录规则。',
  browser_original_page_closed: '原页面已关闭，请选择仍然存在的页面。',
  browser_private_login_waiting_user: '页面正在处理私有资料，请完成网站操作后交回 AI。',
  browser_translation_source_changed: '原文已更新，请重新翻译。',
  browser_translation_not_ready: '这份译文尚未完成，可在任务列表查看进度。',
  browser_translation_language_pack_missing: '当前本地离线仅内置中英双向，尚未安装所需语言包，请前往设置下载或改用 AI 模型翻译。',
  browser_translation_local_language_unsupported: '本地离线翻译暂不支持该语种，请改用 AI 模型翻译。',
  browser_translation_local_runtime_missing: '未找到本地离线翻译引擎组件，请检查安装包完整性。',
  browser_language_pack_unknown: '未识别该语言包，请刷新页面后重试。',
  browser_language_pack_direction_invalid: '语言包安装方向参数无效。',
  browser_language_pack_bundled_protected: '内置中英语言包随应用分发，不支持卸载。',
  browser_language_pack_integrity_failed: '语言包文件校验未通过，已放弃写入，请重试或切换下载源。',
  browser_language_pack_mirror_invalid: '自定义镜像地址格式无效，请输入完整的 HTTPS 或 HTTP 地址。',
  browser_language_pack_import_invalid: '所选文件不是有效的语言包压缩包（.zip）。',
  browser_language_pack_import_no_matching_model: '压缩包中未匹配到完整的官方 Bergamot 语言包文件（SHA-256 校验未命中）。',
  browser_save_offer_expired: '这次保存提示已失效，可从设置手动添加资料。',
}
export function isBrowserOsAuthCanceled(value: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value ?? '')
  return /\bbrowser_os_auth_canceled\b/u.test(message)
}
export function browserUserServiceError(value: unknown) { const message = value instanceof Error ? value.message : String(value); const code = message.match(/\bbrowser_[a-z_]+\b/u)?.[0]; return code && MESSAGES[code] || message }
