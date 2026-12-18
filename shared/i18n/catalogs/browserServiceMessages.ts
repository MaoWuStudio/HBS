// SPDX-License-Identifier: MPL-2.0
/** Browser user-service UI copy; user data and webpage text never pass through this catalog. */
export const BROWSER_SERVICE_COPY = {
  "translationBilingual": ["双语对照", "Bilingual"],
  "translationDisplayMode": ["译文显示方式", "Translation display"],
  "translationHoverOriginal": ["悬停查看原文", "Show original on hover"],
  "translationNative": ["本地离线 · 原生加速", "Offline · Native acceleration"],
  "translationWasm": ["本地离线 · WASM", "Offline · WASM"],
  "osAuth": ["填充或查看密码前验证身份", "Verify identity before filling or viewing passwords"],
  "helloMissing": ["当前系统未启用 Windows Hello，已使用本机加密存储直接保护", "Windows Hello is not configured. Your saved data is protected by local encryption."],
  "osAuthFailed": ["系统身份验证未完成，请重试。", "System verification did not finish. Try again."],
  "importTitle": ["导入浏览器数据", "Import browser data"],
  "importButton": ["导入数据…", "Import data…"],
  "importDesc": ["从 Microsoft Edge、Google Chrome 导入密码、登录 Cookie、浏览记录或 CSV 密码文件", "Import passwords, sign-in cookies, browsing history from Microsoft Edge or Google Chrome, or passwords from a CSV file"],
  "importSourceLabel": ["数据来源", "Data source"],
  "importCsvFileHelp": ["从浏览器或密码管理器导出的 CSV 文件读取", "Read from a CSV exported by a browser or password manager"],
  "importCsvOnly": ["CSV 仅包含账号密码", "CSV files contain only account credentials"],
  "importChecking": ["正在检查可导入数据…", "Checking available data…"],
  "importStoreLocked": ["文件被浏览器占用，请关闭浏览器后重试", "File in use. Close the browser and try again."],
  "importStoreCount": ["可导入 {{n}} 条", "{{n}} available to import"],
  "importStorePartial": ["可导入 {{n}} 条 · {{m}} 条受 v20 保护将跳过", "{{n}} available · {{m}} protected by v20 will be skipped"],
  "importProtected": ["{{m}} 条受应用绑定加密（v20）保护，无法直接读取", "{{m}} protected by app-bound encryption (v20) cannot be read directly"],
  "importNoRecords": ["此配置下暂无可导入记录", "No records available to import from this profile"],
  "importStoreError": ["数据文件无法读取", "Data file could not be read"],
  "importRecheckHint": ["所选浏览器正在运行并占用数据文件，关闭该浏览器后可重新检测", "The selected browser is using a data file. Close it and check again."],
  "importRecheck": ["重新检测", "Check again"],
  "importFullCsv": ["改从导出的 CSV 文件导入完整密码…", "Import all passwords from an exported CSV instead…"],
  "importSelect": ["选择要导入到内置浏览器的数据", "Choose data to import into the built-in browser"],
  "importFrom": ["从", "From"],
  "importCSV": ["从 CSV 文件导入密码…", "Import passwords from CSV…"],
  "importCloseHint": ["导入前，建议先关闭所选浏览器以避免文件占用", "Close the source browser to avoid locked files."],
  "importPasswords": ["已保存的密码", "Saved passwords"],
  "importCookies": ["Cookie（网站登录状态）", "Cookies (website sign-ins)"],
  "importHistory": ["浏览记录", "Browsing history"],
  "importCSVLink": ["或从导出的 CSV 文件导入密码…", "Or import passwords from an exported CSV…"],
  "importAppBound": ["应用绑定加密（v20）条目：密码 {{p}}，Cookie {{c}}。", "App-bound (v20) entries: passwords {{p}}, cookies {{c}}."],
  "importReadLocked": ["文件被占用", "File in use"],
  "importUnreadable": ["无法读取", "Unreadable"],
  "importProfileCredentialsUnavailable": ["当前无法从此配置直接导入密码或登录 Cookie。", "Passwords and sign-in cookies could not be imported directly from this profile."],
  "importV20SkippedPasswords": ["未导入的 v20 密码条目：{{n}}", "v20 password entries not imported: {{n}}"],
  "importV20SkippedCookies": ["未导入的 v20 Cookie 条目：{{n}}", "v20 cookie entries not imported: {{n}}"],
  "importHint": ["密码从浏览器导出的 CSV 文件读取。导入后，请在网站上重新登录。", "Choose a CSV exported by your password manager. Sign in again on each website."],
  "importSummary": ["已导入 {{p}} 条密码 · {{c}} 条 Cookie · {{h}} 条浏览记录", "Imported {{p}} passwords · {{c}} cookies · {{h}} history entries"],
  "importSkipped": ["已跳过 {{n}} 条重复或无效记录", "Skipped {{n}} duplicate or invalid entries"],
  "importLocked": ["来源文件被占用或正在更新，请关闭浏览器后重试。", "The source is locked or changing. Close the browser and retry."],
  "importBadPasswords": ["无法导入此配置的已保存密码。", "Could not import saved passwords from this profile."],
  "importBadCookies": ["无法导入此配置的 Cookie。", "Could not import cookies from this profile."],
  "importBadHistory": ["无法导入此配置的浏览记录。", "Could not import history from this profile."],
  "importBadCSV": ["无法导入密码，请检查 CSV 表头和本机加密存储。", "Could not import passwords. Check the CSV headers and local encrypted storage."],
  "importBadSource": ["无法读取浏览器配置", "Could not read browser profiles"],
  "importFailed": ["导入失败，请重新选择来源并重试", "Import failed. Select a source and retry."],
  "importAction": ["导入", "Import"],
  "importDone": ["完成", "Done"],
  "saveAddress": ["保存地址", "Save address"],
  "updateAddress": ["更新地址", "Update address"],
  "notNow": ["暂不", "Not now"],
  "saveOfferEditDetails": ["编辑详情", "Edit details"],
  "savedToastAccount": ["已保存网站账号", "Website account saved"],
  "savedToastCard": ["已保存银行卡", "Card saved"],
  "savedToastAddress": ["已保存地址资料", "Address saved"],
  "saveFilledForm": ["保存当前已填资料", "Save filled form"],
  "relatedSiteAccounts": ["同站点相关账号", "Related site accounts"],
  "translationPreferences": ["翻译偏好", "Translation preferences"],
  "translationModel": ["翻译模型", "Translation model"],
  "followSessionModel": ["跟随当前会话模型", "Follow current chat model"],
  "autoApplyCached": ["回访时自动显示本地译本", "Automatically apply saved translations"],
  "autoApplyCachedDesc": ["重新打开已翻译过的网页时直接加载本地缓存译本，可随时切回原文", "Apply locally cached translations immediately when revisiting translated pages"],
  "autoTranslateRules": ["自动翻译规则", "Automatic translation rules"],
  "autoTranslateLanguages": ["自动翻译的语言", "Auto-translate languages"],
  "autoTranslateLanguagesDesc": ["检测到网页为这些语言时自动翻译为默认目标语言", "Automatically translate pages detected in these languages"],
  "autoTranslateSites": ["自动翻译的网站", "Auto-translate websites"],
  "autoTranslateSitesDesc": ["打开这些来源的页面时自动翻译", "Automatically translate pages from these origins"],
  "addLanguage": ["添加语言", "Add language"],
  "addSite": ["添加网站", "Add site"],
  "sitePlaceholder": ["输入域名或网址，如 github.com", "Enter a domain or URL, e.g. github.com"],
  "alwaysTranslateSite": ["始终自动翻译此网站", "Always translate this site"],
  "alwaysTranslateLanguage": ["自动翻译此语言网页", "Auto-translate pages in this language"],
  "localTranslationLibrary": ["本地译本库", "Saved translations"],
  "clearFailedRecords": ["清理失败项", "Clear failed"],
  "filterAll": ["全部", "All"],
  "filterCompleted": ["已缓存", "Cached"],
  "filterFailed": ["失败", "Failed"],
  "proofread": ["校对", "Proofread"],
  "openInBrowser": ["打开", "Open"],
  "cachedApplied": ["已应用本地译本", "Saved translation applied"],
  "partialChangesHint": ["页面有更新可补翻", "Page has untranslated updates"],
  "translateUpdates": ["补翻更新", "Translate updates"],
  "retranslatePage": ["重新整页翻译", "Retranslate full page"],
  "editInstructions": ["编辑要求", "Edit instructions"],
  "customInstructionsPlaceholder": ["补充术语表、语气或保留不译的内容（失焦自动保存）", "Add terminology, tone, or keep-original rules (saved automatically)"],
  "proofreadTitle": ["校对与修订译文", "Proofread translation"],
  "sourceSegment": ["原文", "Source"],
  "translatedSegment": ["译文", "Translation"],
  "editedBadge": ["已人工修订", "Edited"],
  "preferencesUnavailable": ["部分浏览器设置无法读取。其他设置仍可使用，原有数据已保留。", "Some browser settings could not be read. You can still change other settings, and the saved data has been kept."],
  extensionSidePanelClose: ["关闭侧栏", "Close side panel"],
  extensionImport: ["仅导入安装包，不包含原浏览器的配置和用户脚本", "Imports extension packages only, without existing browser settings or user scripts"],
  extension0: ["扩展", "Extensions"],
  extension1: ["管理扩展", "Manage extensions"],
  extension2: ["添加扩展", "Add extension"],
  extension3: ["从浏览器导入", "Import from a browser"],
  extension4: ["从 Edge / Chrome 导入", "Import from Edge / Chrome"],
  extension5: ["安装 ZIP…", "Install ZIP…"],
  extension6: ["安装文件夹…", "Install folder…"],
  extension7: ["搜索扩展", "Search extensions"],
  extension8: ["固定到工具栏", "Pin to toolbar"],
  extension9: ["扩展详情", "Extension details"],
  extension10: ["启用扩展", "Enable extension"],
  extension11: ["扩展选项", "Extension options"],
  extension12: ["重新加载", "Reload"],
  extension13: ["允许访问本地文件", "Allow access to local files"],
  extension14: ["允许用户脚本", "Allow user scripts"],
  extension15: ["权限与站点", "Permissions and sites"],
  extension16: ["无额外权限", "No additional permissions"],
  extension17: ["所有网站", "All websites"],
  extension18: ["正在查找扩展…", "Finding extensions…"],
  extension19: ["未找到可导入的扩展", "No extensions found to import"],
  extension20: ["安装选中的扩展", "Install selected extensions"],
  extension21: ["已安装", "Installed"],
  extension22: ["尚未安装扩展", "No extensions installed"],
  extension23: ["没有匹配的扩展", "No matching extensions"],
  extension24: ["移除扩展", "Remove extension"],
  extension25: ["同时清除扩展数据（无法恢复）", "Also erase extension data (cannot be undone)"],
  extension26: ["返回", "Back"],
  extension27: ["关闭", "Close"],
  extension28: ["取消", "Cancel"],
  extension29: ["移除", "Remove"],

  library0: ["网页操作", "Page actions"],
  library1: ["页面尺寸", "Page size"],
  library2: ["查看批注", "View annotations"],
  library3: ["下载", "Downloads"],
  library4: ["全部下载", "All downloads"],
  library5: ["正在下载 {{count}} 个文件", "Downloading {{count}} files"],
  library6: ["下载进度", "Download progress"],
  library7: ["暂无下载", "No downloads"],
  library8: ["已暂停", "Paused"],
  library9: ["下载中", "Downloading"],
  library10: ["打开文件", "Open file"],
  library11: ["所在文件夹", "Show in folder"],
  library12: ["浏览器设置", "Browser settings"],
  library13: ["下载位置", "Download location"],
  library14: ["系统下载文件夹", "System Downloads folder"],
  library15: ["下载前询问保存位置", "Ask where to save each file"],
  library16: ["更改", "Change"],
  library17: ["下载记录", "Download history"],
  library18: ["搜索浏览历史", "Search browsing history"],
  library19: ["搜索下载记录", "Search downloads"],
  library20: ["搜索网页或网址", "Search pages or URLs"],
  library21: ["搜索文件名或来源", "Search filenames or sources"],
  library22: ["清空记录", "Clear history"],
  library23: ["将清空浏览历史，此操作无法撤销。", "Browsing history will be cleared. This cannot be undone."],
  library24: ["将清除已结束的下载记录，保留下载文件和正在进行的下载。", "Finished download records will be cleared. Downloaded files and active downloads will be kept."],
  library25: ["删除记录", "Delete record"],
  library26: ["移除记录", "Remove record"],
  library27: ["没有匹配的记录", "No matching records"],
  library28: ["暂无浏览历史", "No browsing history"],
  library29: ["清除浏览数据？", "Clear browsing data?"],
  library30: ["将清除 Cookie、网站数据和缓存，需要重新登录网站。下载文件、浏览历史和保存的账号将保留。", "Cookies, site data and cache will be cleared. You will need to sign in again. Downloaded files, browsing history and saved accounts will be kept."],
  library31: ["下载尚未完成。", "The download has not finished."],
  library32: ["下载文件已移动或删除。", "The downloaded file was moved or deleted."],
  library33: ["请先取消下载，再移除记录。", "Cancel the download before removing its record."],
  library34: ["常规", "General"],
  library35: ["继续下载", "Resume download"],
  library36: ["暂停下载", "Pause download"],
  library37: ["取消下载", "Cancel download"],
  library38: ["下载已暂停", "Downloads paused"],
  library39: ["从列表中移除，保留文件", "Remove from list; keep file"],
  library40: ["打开下载文件夹", "Open downloads folder"],
  library41: ["清空浏览历史", "Clear browsing history"],
  library42: ["清空下载记录", "Clear download history"],
  library43: ["下载设置", "Download settings"],
  library44: ["今天", "Today"],
  library45: ["昨天", "Yesterday"],
  library46: ["从历史记录中删除", "Remove from history"],

  saveWebsiteData: ['保存网站资料', 'Save website data'],
  readingSubmittedData: ['正在读取本次提交的资料…', 'Reading the submitted data…'],
  saveWebsiteAccount: ['保存网站账号', 'Save website account'],
  updateWebsiteAccount: ['更新网站账号', 'Update website account'],
  saveCard: ['保存银行卡', 'Save card'],
  updateCard: ['更新银行卡', 'Update card'],
  emptyLoginScope: ['来源留空只用于账号所属网站；工作区、会话和到期时间留空表示不限制对应范围。', 'An empty origin list uses the account’s own website. Empty workspace, conversation and expiry fields leave those scopes unrestricted.'],
  "workflow0": ["使用保存的账号登录", "Sign in with a saved account"],
  "workflow1": ["选择账号", "Choose account"],
  "workflow2": ["填入后提交登录表单", "Submit the sign-in form after filling"],
  "workflow3": ["确认使用", "Confirm use"],
  "workflow4": ["拒绝", "Decline"],
  "workflow5": ["私有网站登录", "Private website sign-in"],
  "workflow6": ["正在打开私有登录页面", "Opening private sign-in page"],
  "workflow7": ["等待你完成网站登录或验证", "Waiting for you to finish sign-in or verification"],
  "workflow8": ["查看登录页面", "View sign-in page"],
  "workflow9": ["登录已完成，交回 AI", "Sign-in completed; return to AI"],
  "workflow10": ["取消请求", "Cancel request"],
  "workflow11": ["使用主体", "Allowed actor"],
  "workflow12": ["主智能体与子任务", "Main agent and subtasks"],
  "workflow13": ["主智能体", "Main agent"],
  "workflow14": ["子任务", "Subtasks"],
  "workflow15": ["允许工作区 ID，每行一个", "Allowed workspace IDs, one per line"],
  "workflow16": ["允许会话 ID，每行一个", "Allowed chat IDs, one per line"],
  "workflow17": ["本机加密不可用，资料尚未保存。", "OS encryption is unavailable. Your data has not been saved."],
  "workflow18": ["无法解密已保存的资料，请检查当前系统用户。", "Saved data could not be decrypted. Check the current OS user."],
  "workflow19": ["保存的资料格式不正确，请检查输入。", "The saved-data format is invalid. Check your input."],
  "workflow20": ["这份资料已被删除，请重新选择。", "This entry was deleted. Choose another."],
  "workflow21": ["请填写账号和密码。", "Enter an account and password."],
  "workflow22": ["请填写银行卡号。", "Enter the card number."],
  "workflow23": ["关联的账单地址已删除，请重新选择。", "The linked billing address was deleted. Choose another."],
  "workflow24": ["页面已变化，请重新识别当前表单。", "The page changed. Detect the current form again."],
  "workflow25": ["登录表单的目标来源已变化，请在网站上手动完成。", "The sign-in destination changed. Continue manually on the website."],
  "workflow26": ["请在登录页面继续操作；额外验证由你完成。", "Continue on the sign-in page. Complete any additional verification yourself."],
  "workflow27": ["私有登录未完成，可查看页面继续操作或取消请求。", "Private sign-in is incomplete. View the page to continue or cancel the request."],
  "workflow28": ["私有登录页面打开失败，请检查网址后重试。", "The private sign-in page could not open. Check the URL and retry."],
  "workflow29": ["当前账号规则不允许这次 AI 登录。", "The account rules do not permit this AI sign-in."],
  "workflow30": ["这次登录请求已撤回，不能继续旧操作。", "This sign-in request was withdrawn. The old operation cannot continue."],
  "workflow31": ["当前业务页面不在这个账号允许的来源中，请检查登录规则。", "The current business page is outside this account’s allowed origins. Check the sign-in rules."],
  "workflow32": ["原页面已关闭，请选择仍然存在的页面。", "The original page was closed. Choose an existing page."],
  "workflow33": ["页面正在处理私有资料，请完成网站操作后交回 AI。", "This page is handling private data. Complete the website step before returning it to AI."],
  "workflow34": ["这份译文尚未完成，可在任务列表查看进度。", "This translation is not complete. Check its task progress."],
  "workflow35": ["这次保存提示已失效，可从设置手动添加资料。", "This save offer expired. Add the data manually in settings."],
  "siteInfo": [
    "站点信息",
    "Site information"
  ],
  "unknown": [
    "连接状态未知",
    "Connection status unknown"
  ],
  "secure": [
    "连接已加密",
    "Connection encrypted"
  ],
  "insecure": [
    "连接不安全",
    "Connection not secure"
  ],
  "local": [
    "本地文件",
    "Local file"
  ],
  "certificate": [
    "证书详情",
    "Certificate details"
  ],
  "noCertificate": [
    "当前没有可用的证书详情。",
    "Certificate details are unavailable."
  ],
  "subject": [
    "颁发给",
    "Issued to"
  ],
  "issuer": [
    "颁发者",
    "Issued by"
  ],
  "validity": [
    "有效期",
    "Expiry"
  ],
  "autofill": [
    "账号与自动填充",
    "Accounts and autofill"
  ],
  "accounts": [
    "账号",
    "Accounts"
  ],
  "cards": [
    "银行卡",
    "Cards"
  ],
  "addresses": [
    "地址与联系信息",
    "Addresses and contact details"
  ],
  "addAccount": [
    "添加账号",
    "Add account"
  ],
  "addCard": [
    "添加银行卡",
    "Add card"
  ],
  "addAddress": [
    "添加地址",
    "Add address"
  ],
  "noData": [
    "尚未保存资料",
    "No saved data"
  ],
  "searchSaved": [
    "搜索保存的资料",
    "Search saved data"
  ],
  "searchSavedHint": [
    "搜索网站、别名或资料",
    "Search sites, aliases or saved data"
  ],
  "siteAddress": [
    "网站地址",
    "Website address"
  ],
  "siteName": [
    "网站名称",
    "Website name"
  ],
  "accountEditor": [
    "编辑网站账号",
    "Edit website account"
  ],
  "cardEditor": [
    "编辑银行卡",
    "Edit card"
  ],
  "addressEditor": [
    "编辑地址与联系信息",
    "Edit address and contact details"
  ],
  "account": [
    "网站账号",
    "Website account"
  ],
  "alias": [
    "别名",
    "Alias"
  ],
  "cardAlias": [
    "卡片别名",
    "Card alias"
  ],
  "username": [
    "账号",
    "Account"
  ],
  "password": [
    "密码",
    "Password"
  ],
  "cardNumber": [
    "卡号",
    "Card number"
  ],
  "cardHolder": [
    "持卡人",
    "Cardholder"
  ],
  "securityCode": [
    "安全码",
    "Security code"
  ],
  "saveSecurityCode": [
    "保存安全码",
    "Save security code"
  ],
  "billing": [
    "账单地址",
    "Billing address"
  ],
  "shipping": [
    "收货地址",
    "Shipping address"
  ],
  "sameAddress": [
    "收货地址与账单地址相同",
    "Use billing address for shipping"
  ],
  "noAddress": [
    "不关联地址",
    "No linked address"
  ],
  "noFillAddress": [
    "不填地址",
    "Do not fill an address"
  ],
  "chooseAddress": [
    "选择地址",
    "Choose address"
  ],
  "addBilling": [
    "添加账单地址",
    "Add billing address"
  ],
  "fromPage": [
    "从当前页面识别",
    "Detect from current page"
  ],
  "name": [
    "姓名",
    "Name"
  ],
  "company": [
    "公司",
    "Company"
  ],
  "email": [
    "邮箱",
    "Email"
  ],
  "phone": [
    "电话",
    "Phone"
  ],
  "country": [
    "国家/地区",
    "Country / region"
  ],
  "region": [
    "省/州",
    "State / province"
  ],
  "city": [
    "城市",
    "City"
  ],
  "district": [
    "区县",
    "District"
  ],
  "line1": [
    "地址行 1",
    "Address line 1"
  ],
  "line2": [
    "地址行 2",
    "Address line 2"
  ],
  "postal": [
    "邮编",
    "Postal code"
  ],
  "loginRules": [
    "AI 登录规则",
    "AI sign-in rules"
  ],
  "defaultRules": [
    "默认 AI 登录规则",
    "Default AI sign-in rule"
  ],
  "inherit": [
    "继承默认规则",
    "Use default rule"
  ],
  "userOnly": [
    "仅本人使用",
    "User only"
  ],
  "ask": [
    "每次询问",
    "Ask each time"
  ],
  "auto": [
    "按规则自动使用",
    "Use automatically under rules"
  ],
  "origins": [
    "允许来源，每行一个",
    "Allowed origins, one per line"
  ],
  "deadline": [
    "授权到期时间，可留空",
    "Authorization expiry (optional)"
  ],
  "useMode": [
    "使用方式",
    "Usage"
  ],
  "more": [
    "更多操作",
    "More actions"
  ],
  "separateRule": [
    "单独规则",
    "Custom rule"
  ],
  "deleteData": [
    "删除保存的资料",
    "Delete saved data"
  ],
  "removeInfo": [
    "只移除 HBS 保存的资料，网站登录和绑卡保持不变。",
    "Only removes data saved in HBS. Website sessions and linked cards are preserved."
  ],
  "translation": [
    "网页翻译",
    "Webpage translation"
  ],
  "original": [
    "原文",
    "Original"
  ],
  "history": [
    "翻译历史记录",
    "Translation history"
  ],
  "historyLink": [
    "历史记录",
    "History"
  ],
  "custom": [
    "自定义翻译",
    "Custom translation"
  ],
  "otherLanguage": [
    "其他语言…",
    "Other language…"
  ],
  "manageTranslations": [
    "管理译文",
    "Manage translations"
  ],
  "language": [
    "目标语言",
    "Target language"
  ],
  "instructions": [
    "翻译要求",
    "Translation instructions"
  ],
  "instructionsHint": [
    "输入翻译要求、术语或风格…",
    "Enter translation requirements, terms or style…"
  ],
  "previous": [
    "参考上一译本",
    "Use a previous translation"
  ],
  "noHistory": [
    "暂无翻译记录",
    "No translation history"
  ],
  "searchHistory": [
    "搜索翻译历史",
    "Search translation history"
  ],
  "searchHistoryHint": [
    "搜索网页、语言或翻译要求",
    "Search pages, languages or instructions"
  ],
  "manageTasks": [
    "管理译文与任务",
    "Manage translations and tasks"
  ],
  "runRecord": [
    "本次记录",
    "This translation"
  ],
  "translatePage": [
    "翻译网页",
    "Translate page"
  ],
  "translateOther": [
    "翻译为其他语言…",
    "Translate into another language…"
  ],
  "seeOriginal": [
    "查看原文",
    "Show original"
  ],
  "browserSettings": [
    "浏览器与翻译",
    "Browser and translation"
  ],
  "defaultLanguage": [
    "默认目标语言",
    "Default target language"
  ],
  "channel": [
    "模型渠道",
    "Model provider"
  ],
  "defaultPersona": [
    "跟随默认人格",
    "Use default persona"
  ],
  "defaultModel": [
    "跟随渠道默认模型",
    "Use provider default model"
  ],
  "skill": [
    "翻译技能",
    "Translation skill"
  ],
  "builtin": [
    "内置翻译",
    "Built-in translation"
  ],
  "defaultInstructions": [
    "默认翻译要求",
    "Default instructions"
  ],
  "autoSites": [
    "自动翻译站点，每行一个来源",
    "Auto-translate sites, one origin per line"
  ],
  "autoLanguages": [
    "自动翻译原文语言，每行一个",
    "Auto-translate source languages, one per line"
  ],
  "saveSettings": [
    "保存翻译设置",
    "Save translation settings"
  ],
  "taskManager": [
    "译文与翻译任务",
    "Translations and tasks"
  ],
  "seeRecord": [
    "查看记录",
    "View record"
  ],
  "collapseRecord": [
    "收起记录",
    "Collapse record"
  ],
  "editTranslation": [
    "修订译文",
    "Edit translation"
  ],
  "saveEdit": [
    "保存修订",
    "Save edit"
  ],
  "targetForm": [
    "目标表单",
    "Target form"
  ],
  "manageData": [
    "管理保存的资料",
    "Manage saved data"
  ],
  "fillForm": [
    "填入表单",
    "Fill form"
  ],
  "closePopup": [
    "关闭浮层",
    "Close popup"
  ],
  "fieldMissing": [
    "没有找到可填写的输入框。",
    "No eligible fields were found."
  ],
  "translated": [
    "翻译中",
    "Translating"
  ],
  "cancelled": [
    "已取消",
    "Cancelled"
  ],
  "interrupted": [
    "已中断",
    "Interrupted"
  ],
  "sourceError": [
    "原文已更新，请重新翻译。",
    "The source has changed. Translate again."
  ],
  "savedDataPartiallyUnavailable": [
    "部分资料或登录规则无法读取，原数据已保留。",
    "Some saved data or sign-in rules could not be read. The original data is still saved."
  ],
  "savedEntryUnavailable": [
    "这份资料无法读取或身份有冲突，原数据已保留。",
    "This entry is unreadable or its identity conflicts with another entry. The original data is still saved."
  ],
  "autoTranslateNonSystemLanguage": [
    "非 Windows 显示语言一律自动翻译",
    "Auto-translate all pages not in Windows display language"
  ],
  "autoTranslateNonSystemLanguageWithLangDesc": [
    "检测到网页非当前系统显示语言（{{lang}}）时自动翻译为默认目标语言",
    "Automatically translate pages not in your current system display language ({{lang}})"
  ],
  "autoTranslateNonSystemLanguageDesc": [
    "检测到网页非当前系统显示语言时自动翻译为默认目标语言",
    "Automatically translate pages not in your current system display language"
  ],
  "allNonSystemLanguagesChip": [
    "所有非 Windows 显示语言",
    "All non-Windows display languages"
  ],
  "translatedView": ["译文", "Translated"],
  "translationOfflineShort": ["本地离线", "Offline"],
  "translationOfflineFree": ["本地离线（免费）", "Offline (Free)"],
  "translationAiModel": ["AI 模型", "AI model"],
  "translationEngineLabel": ["翻译方式", "Translation engine"],
  "translationEngineOfflineDesc": ["默认在本机离线翻译，不消耗模型额度，已随包内置中英双向", "Translates locally on your device without using model quota; Chinese ↔ English is built in"],
  "translationEngineAiDesc": ["调用已配置的 AI 模型进行语境化翻译，按渠道计费", "Uses your configured AI model for contextual translation (billed by provider)"],
  "offlineLanguagePacksLabel": ["离线语言包", "Offline language packs"],
  "offlineLanguagePacksDesc": ["中英双向已就绪；阅读日、韩、法、德、俄等其他语种网页可按需下载扩展包", "Chinese ↔ English is ready; download extra language packs for Japanese, Korean, French, German, Russian and more"],
  "manageLanguagePacks": ["管理语言包", "Manage language packs"],
  "autoApplyCachedAiFirstDesc": ["重新打开已翻译过的网页时直接加载本地缓存译本（同网页优先展示 AI 译本），可随时切回原文", "Automatically apply saved translations when revisiting translated pages (preferring AI translations); switch back to original anytime"],
  "retainWebsiteSession": ["保留网站会话", "Keep website sessions"],
  "retainWebsiteSessionDesc": ["在本机保留登录状态与 Cookie，网站过期后仍需重新登录", "Keep sign-in status and cookies on this device; expired sessions still require sign-in"],
  "openLinksInWorkbenchPanel": ["在工作面板打开链接", "Open links in workbench panel"],
  "deleteAction": ["删除", "Delete"],
  "stopAction": ["停止", "Stop"],
  "searchTranslationRecords": ["搜索翻译记录", "Search translation records"],
  "searchTranslationRecordsPlaceholder": ["搜索网页、语言、模型或翻译要求", "Search pages, languages, models or instructions"],
  "packRemovedNotice": ["已卸载语言包", "Removed language pack"],
  "packReadyNotice": ["语言包已就绪", "Language pack ready"],
  "packMirrorSavedNotice": ["已保存语言包下载源", "Saved language pack mirror"],
  "packImportedNotice": ["已从本地导入语言包", "Imported language pack from archive"],
  "packMirrorGroupTitle": ["下载源与离线导入", "Download mirror and offline import"],
  "packMirrorSelectLabel": ["语言包下载源", "Language pack mirror"],
  "packMirrorSelectDesc": ["默认使用 Mozilla 官方全球加速源，所有文件均执行 SHA-256 完整性校验", "Uses Mozilla's official CDN by default; every artifact is verified with SHA-256"],
  "packCustomMirrorOption": ["自定义镜像地址", "Custom mirror URL"],
  "packImportLocalTitle": ["从本地压缩包导入", "Import from local archive"],
  "packImportLocalDesc": ["在内网或离线环境下导入包含官方 Bergamot 模型文件的 .zip 压缩包", "Import a .zip archive containing verified Bergamot model files in offline or intranet environments"],
  "packImportLocalButton": ["导入语言包…", "Import language pack…"],
  "packBundledGroupTitle": ["内置语言包", "Built-in language packs"],
  "packBidirectionalReady": ["双向就绪", "Bidirectional ready"],
  "packBundledBaseTier": ["随安装包内置（base 档）", "Bundled with installer (base tier)"],
  "packOfflineEnZhReady": ["断网可直接互译中英网页", "Translates Chinese ↔ English webpages offline"],
  "packBundledBadge": ["内置", "Built-in"],
  "packExtensionGroupTitle": ["扩展语言包", "Extension language packs"],
  "packSearchLabel": ["搜索语言包", "Search language packs"],
  "packSearchPlaceholder": ["搜索语言名称或代码，如 日语、ja、Français", "Search language name or code, e.g. Japanese, ja, Français"],
  "packBidirectionalInstalled": ["双向已安装", "Bidirectional installed"],
  "packInboundInstalled": ["单向已安装", "Inbound installed"],
  "packOutboundInstalled": ["反向已安装", "Outbound installed"],
  "packDownloadFailed": ["下载失败", "Download failed"],
  "packSupportsBidirectional": ["支持双向离线互译", "Supports bidirectional offline translation"],
  "packInboundSupportedDesc": ["已支持将该语种网页离线译为中文或英文", "Translates pages in this language into Chinese or English offline"],
  "packRemainingOutboundPrefix": ["补齐反向需", "Outbound adds"],
  "packInboundSizeLabel": ["单向（读外文网页）", "Inbound (read webpages)"],
  "packBidirectionalSizeLabel": ["双向互译", "Bidirectional"],
  "packDownloadInbound": ["下载单向", "Download inbound"],
  "packDownloadBidirectional": ["下载双向", "Download bidirectional"],
  "packCompleteBidirectional": ["补齐双向", "Add outbound"],
  "packUninstallVerb": ["卸载", "Remove"],
  "packNoMatch": ["没有匹配的语言包", "No matching language packs"],
  "packUninstallTitle": ["卸载语言包", "Remove language pack"],
  "packUninstallConfirmBody": ["卸载后将释放本地磁盘空间；后续离线翻译该语种网页需重新下载语言包，或单次改用 AI 模型翻译。已缓存的历史译本不会被删除。", "Removing this language pack frees disk space. You can re-download it later or translate once with an AI model. Cached translations are kept."],
  "defaultSearchEngine": ["默认搜索引擎", "Default search engine"],
  "defaultSearchEngineHint": ["地址栏输入关键词与未指定引擎的网页搜索默认使用此服务", "Used for address bar keyword queries and browser searches without an explicit engine"],
  "searchEngineBaidu": ["百度", "Baidu"],
  "autoFitWidePages": ["自动缩宽桌面宽页", "Auto-fit wide desktop pages"],
  "autoFitWidePagesHint": ["默认关闭并以 100% 原生比例渲染响应式网页；开启后将超出面板宽度的桌面页面等比缩小", "Off by default to render responsive pages at 100% native scale; when on, wide desktop pages shrink to fit the panel"],
  "googleEmbeddedLoginHint": ["Google 限制在内嵌视图直接登录账号，可改用主力浏览器伴侣或默认浏览器完成登录", "Google restricts direct sign-in inside embedded views. Sign in via Browser Companion or your default browser."],
  "useBrowserCompanion": ["使用 Chrome / Edge 伴侣", "Use Chrome / Edge Companion"]
} as const
export const EN_US_BROWSER_SERVICE_MESSAGES = Object.fromEntries(Object.entries(BROWSER_SERVICE_COPY).map(([key, value]) => [`browserService.${key}`, value[1]])) as { readonly [K in keyof typeof BROWSER_SERVICE_COPY as `browserService.${K}`]: string }
export const ZH_CN_BROWSER_SERVICE_MESSAGES = Object.fromEntries(Object.entries(BROWSER_SERVICE_COPY).map(([key, value]) => [`browserService.${key}`, value[0]])) as { readonly [K in keyof typeof BROWSER_SERVICE_COPY as `browserService.${K}`]: string }
