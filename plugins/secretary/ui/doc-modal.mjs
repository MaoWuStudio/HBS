// SPDX-License-Identifier: MPL-2.0
import { renderRichMarkdown } from './secretary-markdown.mjs';
import { button, el, icon, request, showError, showNotice, t, tool } from './view.mjs';

export function mountDocumentModal(editor, d, options = {}) {
  editor.className = 'form-modal doc-modal';
  let currentValue = typeof options.value === 'string' ? options.value : '';
  let lastSavedValue = currentValue;
  let editing = Boolean(options.startInEdit || options.createMode);
  let composing = false;
  let saveTimer;
  let textarea;
  let saveChain = Promise.resolve();

  const headerTools = el('div', null, 'doc-head-tools');
  const copyBtn = tool('copy', t('复制全文', 'Copy'), async () => {
    const text = textarea ? textarea.value : currentValue;
    await request('assistant-hub:copy', { text });
    showNotice(t('已复制到剪贴板', 'Copied to clipboard'));
  });
  copyBtn.dataset.docCopy = '';
  headerTools.append(copyBtn);

  let modeBtn;
  if (options.editable && !options.createMode) {
    modeBtn = button('', async () => {
      if (editing) await flushAutoSave();
      editing = !editing;
      paintBody();
      if (editing) textarea?.focus();
    }, 'doc-mode-btn');
    modeBtn.dataset.docModeToggle = '';
    headerTools.append(modeBtn);
  }

  const closeBtn = d.heading.querySelector('[aria-label="' + t('关闭', 'Close') + '"]');
  if (closeBtn) d.heading.insertBefore(headerTools, closeBtn);
  else d.heading.append(headerTools);

  if (options.badge || options.subtitle) {
    const metaBar = el('div', null, 'doc-meta-bar');
    if (options.badge) metaBar.append(el('span', options.badge, 'doc-badge'));
    if (options.subtitle) metaBar.append(el('span', options.subtitle));
    editor.append(metaBar);
  }

  const scroll = el('div', null, 'doc-scroll');
  if (options.topControls) {
    for (const node of Array.isArray(options.topControls) ? options.topControls : [options.topControls]) {
      if (node) scroll.append(node);
    }
  }
  const bodyHost = el('div', null, 'doc-body-host');
  scroll.append(bodyHost);
  if (options.extraSections) {
    for (const node of Array.isArray(options.extraSections) ? options.extraSections : [options.extraSections]) {
      if (node) scroll.append(node);
    }
  }
  editor.append(scroll);

  function commitValue(nextValue) {
    if (options.createMode || !options.onSave) return Promise.resolve();
    if (nextValue === lastSavedValue) return saveChain;
    const target = nextValue;
    lastSavedValue = target;
    currentValue = target;
    d.setSaveState?.('saving');
    saveChain = saveChain.then(async () => {
      try {
        await options.onSave(target);
        d.setSaveState?.('saved');
      } catch (error) {
        d.setSaveState?.('error');
        showError(error);
      }
    });
    return saveChain;
  }

  function flushAutoSave() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    if (textarea) currentValue = textarea.value;
    if (!options.createMode && options.onSave && currentValue !== lastSavedValue) {
      return commitValue(currentValue);
    }
    return saveChain;
  }

  d.registerFlush?.(flushAutoSave);

  function updateModeButton() {
    if (!modeBtn) return;
    modeBtn.replaceChildren(
      icon(editing ? 'eye' : 'edit', 14),
      el('span', editing ? t('预览', 'Preview') : t('编辑', 'Edit'))
    );
  }

  function paintBody() {
    updateModeButton();
    bodyHost.replaceChildren();
    if (editing) {
      const wrap = el('div', null, 'doc-edit-body');
      textarea = el('textarea', null, 'doc-editor-textarea');
      textarea.value = currentValue;
      textarea.placeholder = options.placeholder ?? '';
      textarea.setAttribute('aria-label', options.editorLabel ?? options.title ?? t('内容', 'Content'));
      textarea.addEventListener('compositionstart', () => { composing = true; });
      textarea.addEventListener('compositionend', () => {
        composing = false;
        currentValue = textarea.value;
        if (!options.createMode && options.onSave) {
          clearTimeout(saveTimer);
          saveTimer = setTimeout(() => { void flushAutoSave(); }, 500);
        }
      });
      textarea.addEventListener('input', event => {
        currentValue = textarea.value;
        if (options.createMode || !options.onSave || composing || event.isComposing) return;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => { void flushAutoSave(); }, 500);
      });
      textarea.addEventListener('blur', () => {
        if (!options.createMode && options.onSave) void flushAutoSave();
      });
      wrap.append(textarea);
      bodyHost.append(wrap);
      return;
    }
    textarea = undefined;
    const preview = el('div', null, 'doc-preview-body markdown-body');
    const rendered = renderRichMarkdown(currentValue.trim() ? currentValue : (options.emptyText ?? t('暂无内容', 'No content yet')), {
      t,
      onCopy: text => request('assistant-hub:copy', { text }),
      onNotice: msg => showNotice(msg),
      onOpenLink: (url, meta) => (
        options.onOpenLink
          ? options.onOpenLink(url, Boolean(meta?.preferBuiltin))
          : request('assistant-hub:link', { url })
      ),
    });
    preview.append(rendered);
    bodyHost.append(preview);
  }

  paintBody();

  const footerItems = [];
  if (options.createMode && options.onSave) {
    footerItems.push(button(options.saveLabel ?? t('保存', 'Save'), async () => {
      const val = textarea ? textarea.value : currentValue;
      await options.onSave(val);
      lastSavedValue = val;
      currentValue = val;
      await options.afterCreate?.();
    }, 'primary'));
  }
  if (options.onResetDefault) {
    const resetBtn = button(options.resetLabel ?? t('恢复默认准则', 'Restore default'), async () => {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      await options.onResetDefault();
      currentValue = typeof options.defaultValue === 'string' ? options.defaultValue : '';
      lastSavedValue = currentValue;
      if (textarea) textarea.value = currentValue;
      else paintBody();
      d.setSaveState?.('saved');
      showNotice(t('已恢复默认准则', 'Default prompt restored'));
    });
    resetBtn.dataset.docReset = '';
    footerItems.push(resetBtn);
  }
  if (Array.isArray(options.footerButtons)) {
    footerItems.push(...options.footerButtons);
  }
  if (options.onDelete) {
    footerItems.push(button(options.deleteLabel ?? t('删除', 'Delete'), options.onDelete, 'danger-btn'));
  }
  if (footerItems.length) {
    const footer = el('footer');
    for (const item of footerItems) footer.append(item);
    editor.append(footer);
  }

  return {
    registerCleanup: d.registerCleanup,
    getValue: () => (textarea ? textarea.value : currentValue),
    setValue: next => {
      currentValue = typeof next === 'string' ? next : '';
      lastSavedValue = currentValue;
      if (textarea) textarea.value = currentValue;
      else paintBody();
    },
    flush: flushAutoSave,
  };
}
