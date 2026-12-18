// SPDX-License-Identifier: MPL-2.0
import { ORIGINAL_PAGE_TEXT, TRANSLATION_CONTENT } from './browserTranslationContent'

/** Closed user-service commands; arbitrary scripts and secrets never appear in model tool schemas. */
export type BrowserPageContentCommand =
  | { action: 'text' }
  | { action: 'watchTranslation'; recordId: string; heartbeatMs?: number }
  | { action: 'applyDelta'; recordId: string; paragraphs: { id: string; text: string; source: string }[] }
  | { action: 'apply'; recordId?: string; mode?: 'replace' | 'bilingual'; hover?: boolean; unmatchedIds?: string[]; version?: string; partial?: boolean; language?: string; paragraphs: { id: string; text: string; source: string }[] }
  | { action: 'restore' }
  | { action: 'forms' }
  | { action: 'privacy' }
  | { action: 'language' }
  | { action: 'credentialFields'; selector?: string }
  | { action: 'credentialRead'; fieldId: string; expectedOrigin: string }
  | { action: 'submitLogin'; formId: string; expectedOrigin: string }
  | { action: 'readForm'; formId: string; kind: 'account' | 'card' | 'address'; includeHiddenUsername?: boolean }
  | { action: 'fill'; expectedOrigin?: string; formId: string; kind: 'account' | 'card' | 'address'; values: Record<string, string>; addressMode?: 'billing' | 'shipping' }

/** Executed in a Host-owned isolated world (or the installed headless adapter), not the app renderer. */
export const BROWSER_PAGE_CONTENT_SCRIPT = `(() => {
  const key = '__hbsUserPageContent';
  const state = window[key] ||= { seq: 0, nonce: Date.now().toString(36) + Math.random().toString(36).slice(2), nodes: new Map(), ids: new WeakMap(), blocks: new WeakMap(), forms: new Map(), formIds: new WeakMap(), formFields: new Map(), protectedFields: new Set() };
  state.blocks ||= new WeakMap();
  state.formFields ||= new Map();
  const hash = value => { let h = 2166136261; for (const c of value) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); };
  const isTranslatableText = raw => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (!/[\\p{L}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]/u.test(trimmed)) return false;
    if (/^(?:https?:\\/\\/\\S+|[^\\s@]+@[^\\s@]+\\.[^\\s@]+|[0-9a-f]{7,40}|v?\\d+(?:\\.\\d+)+[-a-z0-9.]*)$/iu.test(trimmed)) return false;
    return true;
  };
  const inferPageLanguage = paragraphs => {
    if (!paragraphs.length) return '';
    const rawDeclared = (document.documentElement.lang || document.body?.lang || document.querySelector('meta[http-equiv="content-language"]')?.getAttribute('content') || '').split(',')[0].trim();
    const declared = /^(?:und|mul|zxx|auto)$/iu.test(rawDeclared) ? '' : rawDeclared;
    const sample = paragraphs.slice(0, 24).map(p => p.text).join(' ').slice(0, 1200);
    if (sample) {
      if (/[\\p{Script=Hiragana}\\p{Script=Katakana}]/u.test(sample)) return /^ja\\b/iu.test(declared) ? declared : 'ja';
      if (/[\\p{Script=Hangul}]/u.test(sample)) return /^ko\\b/iu.test(declared) ? declared : 'ko';
      const han = (sample.match(/\\p{Script=Han}/gu) || []).length;
      const latin = (sample.match(/[A-Za-z]/g) || []).length;
      if (han > 8 && han * 2 >= latin && (!declared || /^en\\b/iu.test(declared))) return 'zh';
    }
    if (declared) return declared;
    if (!sample) return '';
    const han = (sample.match(/\\p{Script=Han}/gu) || []).length;
    const latin = (sample.match(/[A-Za-z]/g) || []).length;
    if (han > 8 && han * 2 >= latin) return 'zh';
    const cyrillic = (sample.match(/\\p{Script=Cyrillic}/gu) || []).length;
    if (cyrillic >= 12 && cyrillic >= latin) return 'ru';
    const arabic = (sample.match(/\\p{Script=Arabic}/gu) || []).length;
    if (arabic >= 12 && arabic >= latin) return 'ar';
    if (latin >= 12) return 'en';
    return '';
  };
  const preserveOuterSpacing = (original, translated) => {
    if (!translated) return translated;
    const lead = /^\\s+/.exec(original)?.[0] || '';
    const trail = /\\s+$/.exec(original)?.[0] || '';
    const core = translated.trim();
    if (!core) return '';
    return (lead ? ' ' : '') + core + (trail ? ' ' : '');
  };
  state.readOriginal ||= ${ORIGINAL_PAGE_TEXT};
  ${TRANSLATION_CONTENT}
  const fieldLabel = field => [
    field.name,
    field.id,
    field.getAttribute('aria-label'),
    field.placeholder,
    ...(field.labels ? [...field.labels].map(l => l.textContent) : []),
  ].filter(Boolean).join(' ').toLowerCase();
  const hasDialCodeHint = field => {
    const prev = (field.previousElementSibling?.textContent || '').trim();
    const parentPrev = (field.parentElement?.previousElementSibling?.textContent || '').trim();
    const sample = [prev, parentPrev].filter(s => s && s.length <= 24).join(' ');
    return /(?:^|\\s)(?:\\+\\d{1,4}|00\\d{1,4}|\\+86|区号)(?:\\s|$)/iu.test(sample);
  };
  const isOtpControl = (field, token, label) => {
    if (token === 'one-time-code') return true;
    if (/captcha|otp|verif|one.?time|code|验证码|校验码|动态码|短信码|search|搜索/iu.test(label) && !/postal|zip|邮编|security.?code|安全码|cvv|cvc|area.?code|country.?code|dial.?code|区号/iu.test(label)) return true;
    const inputMode = (field.inputMode || field.getAttribute?.('inputmode') || '').toLowerCase();
    const maxLen = Number(field.maxLength);
    if (inputMode === 'numeric' && maxLen >= 4 && maxLen <= 8 && !/phone|mobile|\\btel\\b|手机|电话|postal|zip|邮编|cvv|cvc/iu.test(label)) return true;
    return false;
  };
  const autocompleteTokens = field => (field.autocomplete || '').toLowerCase().trim().split(/\\s+/).filter(Boolean);
  const AUTOCOMPLETE_MODIFIERS = new Set(['webauthn', 'shipping', 'billing', 'home', 'work', 'mobile', 'fax', 'pager']);
  const resolveAutocompleteToken = tokens => {
    for (let i = tokens.length - 1; i >= 0; i -= 1) {
      const t = tokens[i];
      if (t.startsWith('section-') || AUTOCOMPLETE_MODIFIERS.has(t)) continue;
      return t;
    }
    return '';
  };
  const isAccountIdentifierLabel = label => /\\bidentifier\\b|user.?name|login|log.?in|sign.?in|account|member|userid|账号|账户|用户名|登录|登陆/iu.test(label);
  const isEmailLabel = label => /email|e-mail|邮箱|电子邮件|电子邮箱/iu.test(label);
  const isPhoneControl = (field, type, inputMode, label) => {
    if (type === 'email') return false;
    if (type === 'tel' || inputMode === 'tel') return true;
    if (['text', ''].includes(type) && hasDialCodeHint(field)) return true;
    if (/phone|mobile|cellphone|\\btel\\b|手机号?|电话|联系方式/iu.test(label)) {
      if (isEmailLabel(label) || isAccountIdentifierLabel(label)) return false;
      return true;
    }
    return false;
  };
  const fieldName = (field, kind, options = {}) => {
    const tokens = autocompleteTokens(field), token = resolveAutocompleteToken(tokens);
    const names = {
      'username': 'username', 'current-password': 'password', 'new-password': 'password',
      'cc-name': 'holder', 'cc-number': 'number', 'cc-exp': 'expiry', 'cc-exp-month': 'month', 'cc-exp-year': 'year', 'cc-csc': 'cvv',
      'name': 'name', 'given-name': 'name', 'family-name': 'name', 'organization': 'company',
      'email': 'email', 'tel': 'phone', 'tel-national': 'phone', 'tel-local': 'phone', 'country': 'country', 'country-name': 'country',
      'address-level1': 'region', 'address-level2': 'city', 'address-level3': 'district',
      'address-line1': 'line1', 'address-line2': 'line2', 'street-address': 'line1', 'postal-code': 'postal',
    };
    const label = fieldLabel(field);
    if (isOtpControl(field, token, label)) return null;
    if (token === 'new-password' && kind === 'account' && options.forAutofill) return null;
    if (kind === 'account' && ['email', 'tel', 'tel-national', 'tel-local'].includes(token)) return 'username';
    if (names[token]) {
      const name = names[token];
      if (kind === 'account' && !['username', 'password'].includes(name)
        || kind === 'card' && !['holder', 'number', 'expiry', 'month', 'year', 'cvv'].includes(name)
        || kind === 'address' && ['username', 'password', 'holder', 'number', 'expiry', 'month', 'year', 'cvv'].includes(name)) return null;
      return name;
    }
    const type = (field.type || '').toLowerCase();
    const inputMode = (field.inputMode || field.getAttribute?.('inputmode') || '').toLowerCase();
    if (kind === 'account') {
      if (type === 'password') return 'password';
      if (['text', 'email', 'tel', ''].includes(type) && (type === 'email' || isPhoneControl(field, type, inputMode, label) || isEmailLabel(label) || isAccountIdentifierLabel(label))) return 'username';
    }
    if (kind === 'card') {
      if (/card.?num|cc.?num|\\bpan\\b|卡号|银行卡|信用卡/iu.test(label)) return 'number';
      if (/card.?holder|cc.?name|name.?on.?card|持卡人|卡主/iu.test(label)) return 'holder';
      if (/\\bcvv\\b|\\bcvc\\b|\\bcsc\\b|security.?code|安全码/iu.test(label)) return 'cvv';
      if (/exp.?month|cc.?month|到期月|有效月/iu.test(label)) return 'month';
      if (/exp.?year|cc.?year|到期年|有效年/iu.test(label)) return 'year';
      if (/expir|cc.?exp|valid.?thru|mm\\s*\\/\\s*yy|有效期|到期/iu.test(label)) return 'expiry';
    }
    if (kind === 'address') {
      if (type === 'password') return null;
      if (type === 'email') {
        if (isAccountIdentifierLabel(label) || /phone|mobile|cellphone|\\btel\\b|手机号?|电话/iu.test(label)) return null;
        return 'email';
      }
      if (type === 'tel' || inputMode === 'tel') return 'phone';
      if (/address.?2|addr.?2|\\bapt\\b|suite|unit|门牌|楼层|地址行\\s*2/iu.test(label)) return 'line2';
      if (/street|address.?1|addr.?1|detail.?addr|详细地址|街道|收货地址|联系地址|地址行\\s*1|^address$|^地址$/iu.test(label)) return 'line1';
      if (/zip|postal|postcode|邮编|邮政编码/iu.test(label)) return 'postal';
      if (/province|state|region|省份|省\\/直辖市|州/iu.test(label)) return 'region';
      if (/\\bcity\\b|城市|所在市/iu.test(label)) return 'city';
      if (/district|county|区县|所在区/iu.test(label)) return 'district';
      if (/country|国家|地区/iu.test(label)) return 'country';
      if (/company|organization|公司|单位/iu.test(label)) return 'company';
      if (isPhoneControl(field, type, inputMode, label)) return 'phone';
      if (isEmailLabel(label) && !isAccountIdentifierLabel(label) && !/phone|mobile|cellphone|\\btel\\b|手机号?|电话/iu.test(label)) return 'email';
      if (/recipient|full.?name|consignee|contact.?name|收件人|收货人|联系人|姓名/iu.test(label)) return 'name';
    }
    return null;
  };
  const isVisibleControl = e => !e.disabled && !e.readOnly && e.type !== 'hidden' && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const collectRoots = () => {
    const roots = [...document.forms];
    const seen = new Set(roots);
    const controls = [...document.querySelectorAll('input,select,textarea')].filter(e => !e.form && isVisibleControl(e));
    for (const control of controls) {
      const container = control.closest('[role="dialog"],dialog,main,section,article,[class*="modal" i],[class*="login" i],[class*="auth" i],[class*="form" i],[class*="checkout" i]') || document.body || document.documentElement;
      if (container && !seen.has(container)) { seen.add(container); roots.push(container); }
    }
    if (!roots.length && (document.body || document.documentElement)) roots.push(document.body || document.documentElement);
    return roots;
  };
  const fields = (form, kind, options = {}) => {
    const all = [...form.querySelectorAll('input,select,textarea')].filter(e => (!form.tagName || form instanceof HTMLFormElement || !e.form) && isVisibleControl(e));
    const matched = all.filter(e => fieldName(e, kind, options));
    if (kind === 'account' && matched.some(e => fieldName(e, 'account', options) === 'password') && !matched.some(e => fieldName(e, 'account', options) === 'username')) {
      const pwIndex = all.findIndex(e => (e.type || '').toLowerCase() === 'password');
      for (let i = pwIndex - 1; i >= 0; i -= 1) {
        const candidate = all[i], type = (candidate.type || '').toLowerCase();
        if (['text', 'email', 'tel', ''].includes(type) && !/search|captcha|otp|验证码/iu.test(fieldLabel(candidate))) {
          candidate.dataset.hbsInferredUsername = '1';
          matched.unshift(candidate);
          break;
        }
      }
    }
    return matched;
  };
  const effectiveFieldName = (field, kind, options = {}) => {
    const direct = fieldName(field, kind, options);
    if (direct) return direct;
    if (kind === 'account' && field.dataset?.hbsInferredUsername === '1') return 'username';
    return null;
  };
  const forms = () => {
    const result = [];
    state.formFields.clear();
    const isSignInPath = /(?:^|\\/)(?:sign[-_]?in|log[-_]?in|oauth2?|sso)(?:\\/|$)/iu.test(location.pathname || '');
    const pageSignInHint = /sign.?in|log.?in|登录|登陆|登入/iu.test(document.title || '');
    for (const form of collectRoots()) {
      let id = state.formIds.get(form); if (!id) { id = state.nonce + '-f' + (++state.seq); state.formIds.set(form, id); state.forms.set(id, form); }
      const accountControls = fields(form, 'account');
      const hasPassword = accountControls.some(e => effectiveFieldName(e, 'account') === 'password');
      const formContextNodes = [...form.querySelectorAll('button,input[type=submit],h1,h2,h3,[role="heading"]')];
      const scopeContainer = formContextNodes.length ? null : form.closest('main,[role="main"],[role="dialog"],dialog,section,article');
      const extraContextNodes = scopeContainer && scopeContainer.querySelectorAll('form').length <= 1
        ? [...scopeContainer.querySelectorAll('h1,h2,h3,[role="heading"],button,input[type=submit]')].slice(0, 8)
        : [];
      const contextText = [form.getAttribute?.('aria-label'), ...formContextNodes, ...extraContextNodes].map(e => typeof e === 'string' ? e : e?.textContent || e?.value || '').join(' ');
      const isSignInContext = /sign.?in|log.?in|登录|登陆|登入|验证码|获取验证码|send.?code|\\bsms\\b/iu.test(contextText)
        || (accountControls.length > 0 && (isSignInPath || pageSignInHint));
      for (const kind of ['account', 'card', 'address']) {
        const kindFields = fields(form, kind);
        const names = kindFields.map(e => effectiveFieldName(e, kind)).filter(Boolean);
        const hasStructuralAddress = names.includes('line1')
          || names.filter(n => ['region', 'city', 'district', 'postal'].includes(n)).length >= 2;
        if (kind === 'address' && (hasPassword || isSignInContext) && !hasStructuralAddress) continue;
        const matches = kind === 'account'
          ? names.includes('password') || names.includes('username')
          : kind === 'card'
            ? names.includes('number')
            : hasStructuralAddress
              || (names.includes('name') && (names.includes('phone') || names.includes('email')));
        if (!matches) continue;
        state.formFields.set(id + ':' + kind, new Set(kindFields));
        const hasNewPassword = kind === 'account' && kindFields.some(e => (e.autocomplete || '').toLowerCase().split(/\\s+/).includes('new-password'));
        const populated = kindFields.some(e => Boolean((e.value || '').trim()));
        result.push({
          id, kind, fields: [...new Set(names)], origin: location.origin,
          destinationOrigin: form instanceof HTMLFormElement ? new URL(form.action || location.href, location.href).origin : location.origin,
          label: form.getAttribute?.('aria-label') || form.id || form.getAttribute?.('name') || '',
          login: kind === 'account' && !hasNewPassword && (names.includes('password') || isSignInContext),
          hasNewPassword,
          populated,
        });
      }
    }
    return result;
  };
  return command => {
    if (command.action === 'credentialFields' || command.action === 'credentialRead') {
      const entries = state.credentialFields ||= new Map(), ids = state.credentialIds ||= new WeakMap();
      const visible = element => element.isConnected && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
      const valueOf = element => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement ? element.value : element.textContent || '';
      if (command.action === 'credentialRead') {
        if (location.origin !== command.expectedOrigin) throw new Error('credential_page_changed');
        const element = entries.get(command.fieldId);
        if (!element || !visible(element)) throw new Error('credential_field_changed');
        return valueOf(element);
      }
      let elements;
      try { elements = [...document.querySelectorAll(command.selector || 'input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]),textarea,code,pre')].filter(visible); }
      catch { throw new Error('credential_field_selector_invalid'); }
      return elements.map(element => {
        let fieldId = ids.get(element); if (!fieldId) { fieldId = state.nonce + '-credential-' + (++state.seq); ids.set(element, fieldId); entries.set(fieldId, element); }
        const value = valueOf(element).trim(), label = element.getAttribute('aria-label') || element.labels?.[0]?.textContent || element.id || element.tagName.toLowerCase();
        return { fieldId, label: value ? label.split(value).join('[hidden]') : label, populated: !!value };
      });
    }
    if (command.action === 'language') return inferPageLanguage(source().paragraphs);
    if (command.action === 'privacy') {
      const sensitive = [...document.querySelectorAll('input[type="password"],input[autocomplete~="cc-number"],input[autocomplete~="cc-csc"],input[autocomplete~="one-time-code"]')];
      const visible = sensitive.filter(field => field.getClientRects().length && getComputedStyle(field).visibility !== 'hidden');
      return { populated: [...state.protectedFields, ...sensitive].some(field => field.isConnected && !!field.value), hasSensitiveForm: !!visible.length,
        hasPasswordOrCardForm: visible.some(field => field.type === 'password' || !field.matches('[autocomplete~="one-time-code"]')) };
    }
    if (command.action === 'text') return source();
    if (command.action === 'watchTranslation') {
      if (!state.shown || state.shown !== command.recordId) return null;
      if (state.changes) return takeChanges();
      return new Promise(resolve => {
        state.waiter?.(null);
        const heartbeat = command.heartbeatMs && setTimeout(() => state.waiter?.({ ids: [], paragraphs: [], language: state.language }), command.heartbeatMs);
        state.waiter = value => { clearTimeout(heartbeat); state.waiter = null; resolve(value); };
      });
    }
    if (command.action === 'applyDelta') {
      if (state.shown !== command.recordId) return { applied: 0 };
      return { applied: applyRows(command.paragraphs) };
    }
    if (command.action === 'apply') {
      let snapshot;
      if (!command.partial) {
        snapshot = source();
        if (command.version && snapshot.version !== command.version) throw new Error('browser_translation_source_changed');
        const byId = new Map(snapshot.paragraphs.map(p => [p.id,p.text]));
        if (command.paragraphs.length !== byId.size || new Set(command.paragraphs.map(p => p.id)).size !== byId.size || command.paragraphs.some(p => byId.get(p.id) !== p.source || typeof p.text !== 'string')) throw new Error('browser_translation_mapping_invalid');
      }
      if (state.shown !== command.recordId) stopWatching();
      clearDisplay();
      state.shown = command.recordId;
      state.mode = command.mode || 'replace';
      if (state.mode === 'bilingual') for (const [id,item] of state.nodes) registerBilingualSlot(id,item);
      state.hover = command.hover === true;
      state.language = command.language || document.documentElement.lang || '';
      const applied = applyRows(command.paragraphs);
      watch();
      if (command.unmatchedIds?.length) {
        const rows = command.unmatchedIds.map(id => state.nodes.get(id)?.node).filter(Boolean);
        queueChange(null,scan(rows));
      }
      return { version: snapshot?.version, applied, total: snapshot?.paragraphs.length ?? state.nodes.size };
    }
    if (command.action === 'restore') { stopWatching(); clearDisplay(); return null; }
    if (command.action === 'forms') return forms();
    const form = state.forms.get(command.formId); if (!form || !form.isConnected) throw new Error('browser_autofill_form_changed');
    if (command.action === 'submitLogin') {
      if (!(form instanceof HTMLFormElement) || location.origin !== command.expectedOrigin || new URL(form.action || location.href, location.href).origin !== command.expectedOrigin) throw new Error('browser_login_destination_changed');
      if (form.method.toLowerCase() !== 'post') throw new Error('browser_login_submit_needs_user');
      const submitters = [...form.querySelectorAll('button,input[type=submit]')].filter(button => !button.disabled && button.getClientRects().length && (button instanceof HTMLButtonElement ? button.type === 'submit' : button.type === 'submit'));
      if (submitters.length !== 1) throw new Error('browser_login_submit_needs_user');
      form.requestSubmit(submitters[0]); return { submitted: true };
    }
    const candidates = fields(form, command.kind, { forAutofill: command.action === 'fill' }), hasSections = candidates.some(field => (field.autocomplete || '').split(/\\s+/).some(token => ['billing', 'shipping'].includes(token)));
    const matched = candidates.filter(field => !command.addressMode || !hasSections && command.addressMode === 'billing' || (field.autocomplete || '').split(/\\s+/).includes(command.addressMode));
    if (command.action === 'readForm') {
      const result = { origin: location.origin };
      for (const field of matched) {
        const name = effectiveFieldName(field, command.kind);
        if (!name) continue;
        state.protectedFields.add(field);
        if (field.value || !(name in result)) result[name] = field.value;
      }
      if (command.kind === 'account' && !result.username && command.includeHiddenUsername) {
        const hiddenUser = [...form.querySelectorAll('input')].find(e => e.value && (fieldName(e, 'account') === 'username' || /user|email|login|account/iu.test([e.name, e.id].filter(Boolean).join(' '))));
        if (hiddenUser) result.username = hiddenUser.value;
      }
      return result;
    }
    if (command.action === 'fill') {
      if (command.expectedOrigin && command.expectedOrigin !== location.origin) throw new Error('browser_autofill_origin_changed');
      if (command.kind === 'account' && form instanceof HTMLFormElement && new URL(form.action || location.href, location.href).origin !== location.origin) throw new Error('browser_login_destination_changed');
      const receipt = [];
      for (const field of matched) {
        const name = effectiveFieldName(field, command.kind, { forAutofill: true }); if (!name || !(name in command.values)) continue;
        const value = command.values[name];
        state.protectedFields.add(field);
        if (field instanceof HTMLSelectElement) { const option = [...field.options].find(o => o.value === value || o.label === value || o.text.trim() === value); if (!option) continue; field.value = option.value; }
        else { const descriptor = Object.getOwnPropertyDescriptor(field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value'); descriptor.set.call(field, value); }
        field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('change', { bubbles: true })); receipt.push(name);
      }
      if (!receipt.length && command.kind === 'address' && command.values.phone) {
        const loginUserField = fields(form, 'account', { forAutofill: true }).find(f => effectiveFieldName(f, 'account', { forAutofill: true }) === 'username' && !(f instanceof HTMLSelectElement));
        if (loginUserField) {
          state.protectedFields.add(loginUserField);
          const descriptor = Object.getOwnPropertyDescriptor(loginUserField instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value');
          descriptor.set.call(loginUserField, command.values.phone);
          loginUserField.dispatchEvent(new Event('input', { bubbles: true }));
          loginUserField.dispatchEvent(new Event('change', { bubbles: true }));
          receipt.push('phone');
        }
      }
      if (!receipt.length && command.addressMode === 'shipping' && !hasSections) return { filled: 0, fields: [], status: 'filled' };
      if (!receipt.length) throw new Error('browser_autofill_fields_unavailable');
      return { filled: receipt.length, fields: receipt, status: 'filled' };
    }
    throw new Error('browser_user_content_action_invalid');
  };
})()`

/** A document-scoped isolated-world observer; never installed in the website's main world. */
export const BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT = `(() => {
  if (window.__hbsPrivateFormListening) return;
  window.__hbsPrivateFormListening = true;
  const content = ${BROWSER_PAGE_CONTENT_SCRIPT};
  const send = value => __hbsPrivateFormObservation(JSON.stringify(value));
  let trustedGesture = null;
  let awaitingFormTransition = false;
  let lastFormsSignature = '[]';
  let mutationTimer = 0;
  let recentUsername = '';
  let activeField = null;
  let badgeHost = null, badgeButton = null;

  const ensureBadge = () => {
    if (badgeHost && badgeHost.isConnected) return;
    badgeHost = document.createElement('div');
    badgeHost.setAttribute('data-hbs-autofill-badge', '');
    badgeHost.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none;';
    const shadow = badgeHost.attachShadow({ mode: 'closed' });
    badgeButton = document.createElement('button');
    badgeButton.type = 'button';
    badgeButton.setAttribute('aria-label', 'Autofill');
    badgeButton.style.cssText = 'position:fixed;display:none;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:1px solid rgba(120,115,108,0.28);border-radius:6px;background:rgba(250,248,245,0.94);color:#7c4a2d;box-shadow:0 2px 6px rgba(0,0,0,0.10);cursor:pointer;pointer-events:auto;';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '12'); svg.setAttribute('height', '12'); svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4');
    svg.append(path);
    badgeButton.append(svg);
    badgeButton.addEventListener('mousedown', event => {
      event.preventDefault();
      event.stopPropagation();
      const target = activeField && activeField.isConnected ? activeField : document.activeElement;
      if (target) emitFieldFocus(target, true);
    });
    shadow.append(badgeButton);
    (document.documentElement || document.body)?.append(badgeHost);
  };

  const hideBadge = () => { if (badgeButton) badgeButton.style.display = 'none'; };

  const locateFieldMatch = target => {
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement)) return null;
    if (target.disabled || target.readOnly || target.type === 'hidden') return null;
    const tokens = (target.autocomplete || '').toLowerCase().split(/\\s+/);
    const label = [target.name, target.id, target.getAttribute('aria-label'), 'placeholder' in target ? target.placeholder : '', ...(target.labels ? [...target.labels].map(l => l.textContent) : [])].filter(Boolean).join(' ').toLowerCase();
    if (tokens.includes('one-time-code') || (/captcha|otp|verif|one.?time|code|验证码|校验码|动态码|短信码|search|搜索/iu.test(label) && !/postal|zip|邮编|security.?code|安全码|cvv|cvc|area.?code|country.?code|dial.?code|区号/iu.test(label))) return null;
    const detected = content({ action: 'forms' });
    const state = window.__hbsUserPageContent;
    for (const entry of detected) {
      const root = state?.forms?.get(entry.id);
      if (!root || !root.contains(target)) continue;
      const matchedFields = state?.formFields?.get(entry.id + ':' + entry.kind);
      if (matchedFields && !matchedFields.has(target)) continue;
      const isNewPassword = entry.kind === 'account' && tokens.includes('new-password');
      return { entry, isNewPassword };
    }
    return null;
  };

  const positionBadge = field => {
    if (!field || !field.isConnected) { hideBadge(); return; }
    const rect = field.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 18) { hideBadge(); return; }
    ensureBadge();
    const top = Math.round(rect.top + (rect.height - 22) / 2);
    const left = Math.round(rect.right - 26);
    badgeButton.style.left = left + 'px';
    badgeButton.style.top = top + 'px';
    badgeButton.style.display = 'inline-flex';
  };

  const emitFieldFocus = (field, explicit = false) => {
    const match = locateFieldMatch(field);
    if (!match) { hideBadge(); return; }
    activeField = field;
    positionBadge(field);
    const rect = field.getBoundingClientRect();
    send({
      action: 'field-focus',
      origin: location.origin,
      formId: match.entry.id,
      kind: match.entry.kind,
      fieldName: field.name || field.id || field.type || match.entry.kind,
      empty: !(field.value || '').trim(),
      isNewPassword: match.isNewPassword,
      explicit,
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
    });
  };

  const checkFormsChanged = () => {
    try {
      const entries = content({ action: 'forms' });
      const sig = JSON.stringify(entries.map(e => [e.id, e.kind, e.fields, e.populated]));
      if (sig !== lastFormsSignature) {
        lastFormsSignature = sig;
        send({ action: 'forms-updated', origin: location.origin, populated: entries.some(entry => entry.populated) || content({ action: 'privacy' }).populated });
      }
      if (awaitingFormTransition && !content({ action: 'privacy' }).hasPasswordOrCardForm) {
        awaitingFormTransition = false;
        send({ action: 'changed', origin: location.origin });
      }
      if (activeField && !activeField.isConnected) {
        const current = document.activeElement;
        if (current && locateFieldMatch(current)) {
          activeField = current;
        } else {
          activeField = null;
          hideBadge();
        }
      }
      if (activeField) positionBadge(activeField);
    } catch { /* Ignore transient DOM teardown. */ }
  };

  new MutationObserver(records => {
    if (records.some(record => [...record.removedNodes].some(node => node instanceof Element && (node.matches('iframe') || node.querySelector('iframe'))))) {
      send({ action: 'changed', origin: location.origin });
    }
    if (mutationTimer) return;
    mutationTimer = setTimeout(() => { mutationTimer = 0; checkFormsChanged(); }, 160);
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'style', 'class', 'type', 'disabled'] });

  window.addEventListener('scroll', () => { if (activeField) positionBadge(activeField); }, true);
  window.addEventListener('resize', checkFormsChanged);

  checkFormsChanged();
  document.addEventListener('focusin', event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    emitFieldFocus(event.target, false);
  }, true);

  document.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!document.hasFocus() && activeField && activeField.isConnected && document.activeElement === activeField) {
        return;
      }
      if (!document.activeElement || !locateFieldMatch(document.activeElement)) { activeField = null; hideBadge(); }
    }, 150);
  }, true);

  const captureContainerSubmission = container => {
    const entries = content({ action: 'forms' }), state = window.__hbsUserPageContent;
    for (const kind of ['account', 'card', 'address']) {
      const entry = entries.find(row => row.kind === kind && (state.forms.get(row.id) === container || state.forms.get(row.id)?.contains(container) || container?.contains?.(state.forms.get(row.id))));
      if (!entry || entry.destinationOrigin !== location.origin) continue;
      const rootEl = state.forms.get(entry.id);
      const values = content({ action: 'readForm', formId: entry.id, kind, includeHiddenUsername: true });
      if (kind === 'account') {
        if (!values.username && recentUsername) values.username = recentUsername;
        if (values.username && !values.password) {
          const hasOtpValue = Boolean(rootEl && [...rootEl.querySelectorAll('input')].some(f => Boolean((f.value || '').trim()) && ((f.autocomplete || '').toLowerCase().split(/\\s+/).includes('one-time-code') || /otp|verif|code|验证码|短信码|动态码/iu.test([f.name, f.id, f.getAttribute('aria-label'), f.placeholder].filter(Boolean).join(' ')))));
          if (hasOtpValue && entry.login) {
            values.password = '';
          } else {
            recentUsername = values.username;
            send({ action: 'draft-username', origin: location.origin, username: values.username });
            continue;
          }
        }
        if (values.password === undefined) continue;
        if (values.password) awaitingFormTransition = true;
      } else if (kind === 'card') {
        if (!values.number || (!values.expiry && !(values.month && values.year))) continue;
      } else if (kind === 'address') {
        const line1 = (values.line1 || '').trim();
        const name = (values.name || '').trim();
        const rawPhone = (values.phone || '').trim();
        const email = (values.email || '').trim();
        const validPhone = rawPhone && !/@/u.test(rawPhone) && !/[a-z]/iu.test(rawPhone) && /^[\\d\\s+\\-().]+$/u.test(rawPhone) && rawPhone.replace(/\\D/g, '').length >= 7 && rawPhone.replace(/\\D/g, '').length <= 20
          ? rawPhone
          : '';
        if (rawPhone && !validPhone) delete values.phone;
        const geoCount = ['region', 'city', 'district', 'postal'].filter(k => Boolean((values[k] || '').trim())).length;
        const hasAddress = Boolean(line1) || geoCount >= 2;
        const hasContact = Boolean(name) && Boolean(validPhone || email);
        if (!hasAddress && !hasContact) continue;
      }
      send({ action: 'submitted', kind, origin: location.origin, title: document.title, values });
    }
  };

  const findEditableFieldTarget = target => {
    const field = target.closest('input,select,textarea');
    if (!field) return null;
    if (field instanceof HTMLInputElement) {
      const inputType = (field.type || '').toLowerCase();
      if (['submit', 'button', 'reset', 'image', 'hidden', 'checkbox', 'radio', 'file'].includes(inputType)) return null;
      return field;
    }
    if (field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement) return field;
    return null;
  };

  for (const type of ['click', 'keydown']) document.addEventListener(type, event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    if (type === 'keydown' && (event.key !== 'Enter' || event.isComposing)) return;
    if (type === 'click') {
      const fieldTarget = findEditableFieldTarget(event.target);
      if (fieldTarget && locateFieldMatch(fieldTarget)) {
        const fieldForm = fieldTarget.form || fieldTarget.closest('form,[role="dialog"],dialog,main,section,article,[class*="modal" i],[class*="login" i],[class*="auth" i],[class*="form" i],[class*="checkout" i]') || document.body;
        trustedGesture = { time: performance.now(), form: fieldForm };
        emitFieldFocus(fieldTarget, false);
        return;
      }
    }
    let control = type === 'click'
      ? event.target.closest('button,input[type="submit"],input[type="button"],[role="button"]')
      : event.target;
    if (!control && type === 'click') {
      const entries = content({ action: 'forms' }), forms = window.__hbsUserPageContent.forms;
      const containers = entries.filter(entry => entry.kind === 'account' && entry.destinationOrigin === location.origin).map(entry => forms.get(entry.id));
      let node = event.target;
      for (let level = 0; node && level <= 3; level++, node = node.parentElement) {
        if (!containers.some(form => form?.contains(node)) || !node.matches('div,a,span')) continue;
        const style = getComputedStyle(node);
        if (node.getClientRects().length && style.visibility !== 'hidden' && style.pointerEvents !== 'none' &&
            (style.cursor === 'pointer' || /btn|button|submit/iu.test(node.className)) &&
            /^(立即|安全|确认|账号|密码)?(登录|登陆|登入|提交|下一步|继续|sign\\s*in|log\\s*in|continue|next|submit)$/iu.test(node.textContent.trim())) { control = node; break; }
      }
    }
    if (!control) return;
    const form = control.form || control.closest('form,[role="dialog"],dialog,main,section,article,[class*="modal" i],[class*="login" i],[class*="auth" i],[class*="form" i],[class*="checkout" i]') || document.body;
    trustedGesture = { time: performance.now(), form };
    // Capture the submitted form before a challenge or asynchronous navigation replaces it.
    if (!(form instanceof HTMLFormElement) || type === 'click' && (control.type === 'submit' || control.type === 'button' || control.matches('[role="button"],div,a,span'))) captureContainerSubmission(form);
  }, true);

  document.addEventListener('input', event => {
    if (!event.isTrusted || !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) return;
    const field = event.target, tokens = (field.autocomplete || '').toLowerCase().split(/\\s+/);
    if (field instanceof HTMLInputElement && field.value && (field.type === 'password' || tokens.some(token => ['cc-number', 'cc-csc', 'one-time-code'].includes(token)))) {
      send({ action: 'private', origin: location.origin });
    }
    const match = locateFieldMatch(field);
    if (match?.entry.kind === 'account' && field instanceof HTMLInputElement && field.type !== 'password' && field.value.trim()) {
      recentUsername = field.value.trim();
    }
  }, true);

  document.addEventListener('submit', event => {
    if (!(event.target instanceof HTMLFormElement)) return;
    const withinGesture = trustedGesture && (performance.now() - trustedGesture.time < 1500) && (trustedGesture.form === event.target || event.target.contains(trustedGesture.form) || trustedGesture.form?.contains?.(event.target));
    if (!withinGesture) return;
    trustedGesture = null;
    captureContainerSubmission(event.target);
  }, true);
  if (document.hasFocus() && document.activeElement) emitFieldFocus(document.activeElement, false);
  window.addEventListener('pagehide', () => { if (awaitingFormTransition) send({ action: 'changed', origin: location.origin }); });
})()`

/**
 * Evaluates an observation or innerText script inside Isolated World 741 while
 * synchronously restoring original source text nodes (`item.source`) and re-applying
 * user translations (`item.applied`) in `finally` within the same JS turn (zero repaint).
 */
export function wrapWithOriginalPageTextScript(innerExpression: string): string {
  return `${ORIGINAL_PAGE_TEXT}(() => (${innerExpression}))`
}
