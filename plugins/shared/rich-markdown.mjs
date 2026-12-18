// SPDX-License-Identifier: MPL-2.0
// Framework-agnostic rich Markdown renderer for HBS workbench plugins
// (zero React, zero emoji literals, local KaTeX DOM rendering).
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import remarkCjkStrikethrough from 'remark-cjk-friendly-gfm-strikethrough';
import remarkMath from 'remark-math';
import katex from 'katex';
import {
  FILE_CATEGORY_ICONS,
  classifyFileCategory,
  formatFileBytes,
  tokenizeCodeLines,
} from './file-format-primitives.mjs';

const CODE_WRAP_STORAGE_KEY = 'hbs.plugin.codeWrap';
const CODE_FOLD_THRESHOLD = 28;
const CODE_FOLD_PREVIEW_LINES = 20;
const MAX_FILE_CANDIDATES = 24;
const SOURCE_PALETTE = [
  'var(--accent-soft)',
  'var(--success-soft)',
  'var(--warning-soft)',
  'var(--danger-soft)',
  'var(--selected)',
  'var(--code-bg)',
];

const CJK_LINK_DELIMITERS = ['（）', '【】', '「」', '『』', '《》', '〈〉'];
const PLAIN_TEXT_LANGS = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'markdown', 'md', 'prompt']);
const FILE_EXT_CANDIDATE_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|kts|c|cpp|cc|cxx|h|hpp|cs|rb|php|swift|scala|css|scss|less|html?|svg|sh|bash|zsh|ps1|bat|cmd|lua|r|dart|vue|svelte|diff|patch|json|jsonc|jsonl|ya?ml|toml|xml|ini|cfg|conf|env|sql|graphql|ipynb|md|markdown|mdx|txt|log|pdf|docx?|odt|rtf|xlsx?|ods|csv|tsv|pptx?|odp|key|zip|tar|gz|tgz|bz2|xz|7z|rar|png|jpe?g|gif|webp|avif|bmp|ico|mp4|webm|mov|qt|m4v|mkv|ogv|avi|mp3|wav|m4a|aac|ogg|oga|flac|opus)$/iu;
const FILE_REF_SUFFIX_RE = /^(.*?)(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:-(\d+))?(?::\d+)?)$/u;

const ICON_PATHS = {
  wrap: 'M3 6h18 M3 12h15a3 3 0 1 1 0 6h-4 m2-2-2 2 2 2 M3 18h4',
  copy: 'M9 9h11v11H9z M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  check: 'm4 12 5 5L20 6',
  down: 'M6 9l6 6 6-6',
  up: 'M18 15l-6-6-6 6',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M2 12h20 M12 2c-6 5-6 15 0 20 6-5 6-15 0-20Z',
  file: 'M5 2h9l5 5v15H5z M14 2v6h5',
  image: 'M3 4h18v16H3z M3 17l5-5 4 4 3-3 6 6 M8 8h.1',
  video: 'M3 6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M17 10l4-2.5v9L17 14',
  music: 'M9 18V5l12-2v13 M6 18m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0 M18 16m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
  text: 'M4 5h16 M4 10h12 M4 15h16 M4 20h9',
  table: 'M3 5h18v14H3z M3 10h18 M9 5v14 M15 5v14',
  layers: 'm3 8 9-5 9 5-9 5Z M3 12l9 5 9-5 M3 16l9 5 9-5',
  archive: 'M3 4h18v4H3z M5 8v12h14V8 M10 12h4',
  code: 'm8 9-4 3 4 3 M16 9l4 3-4 3 M13 6l-2 12',
};

let memoryCodeWrap = false;
const fileResolveCache = new Map();
const MAX_FILE_CACHE_ENTRIES = 128;

function readSavedCodeWrap() {
  try {
    const saved = localStorage.getItem(CODE_WRAP_STORAGE_KEY);
    if (saved === 'true' || saved === 'false') return saved === 'true';
  } catch { /* Opaque sandboxed origins may block localStorage. */ }
  return memoryCodeWrap;
}

function writeSavedCodeWrap(value) {
  memoryCodeWrap = Boolean(value);
  try {
    localStorage.setItem(CODE_WRAP_STORAGE_KEY, String(memoryCodeWrap));
  } catch { /* Ignore storage errors in sandboxed iframes. */ }
}

function svgIcon(name, size = 14) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.7',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  const p = document.createElementNS(svg.namespaceURI, 'path');
  p.setAttribute('d', ICON_PATHS[name] ?? ICON_PATHS.file);
  svg.append(p);
  return svg;
}

function makeEl(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function unmatchedLinkClosingOffset(value) {
  const closing = [];
  for (let index = 0; index < value.length; index += 1) {
    const pair = CJK_LINK_DELIMITERS.find(item => item[0] === value[index]);
    if (pair) closing.push(pair[1]);
    else if (CJK_LINK_DELIMITERS.some(item => item[1] === value[index])) {
      if (closing.pop() !== value[index]) return index;
    }
  }
  return -1;
}

/** Pandoc-style $...$, \(...\), \[...\], ==highlight== and CJK URL boundary trimming without shifting UTF-16 offsets. */
function remarkRichPluginSyntax() {
  const data = this.data();
  const delimited = (opening, closing, type) => ({
    name: type,
    tokenize(effects, ok, nok) {
      let open = 0, close = 0, length = 0, previous = null, escaped = false;
      const start = code => {
        if (open === 0) effects.enter(type);
        if (code !== opening.charCodeAt(open)) return nok(code);
        effects.consume(code);
        open += 1;
        return open === opening.length ? first : start;
      };
      const first = code => {
        if (opening === '$' && (code === 36 || code === null || (code < 33 && code !== 0))) return nok(code);
        return inside(code);
      };
      const inside = code => {
        if (code === null) return nok(code);
        if (!escaped && code === closing.charCodeAt(0)) {
          if (opening === '$' && (previous === null || previous < 33)) return nok(code);
          effects.consume(code);
          close = 1;
          return closing.length === 1 ? after : end;
        }
        escaped = !escaped && code === 92;
        previous = code;
        length += 1;
        effects.consume(code);
        return inside;
      };
      const end = code => {
        if (code === closing.charCodeAt(close)) {
          effects.consume(code);
          close += 1;
          return close === closing.length ? after : end;
        }
        length += close;
        close = 0;
        return inside(code);
      };
      const after = code => {
        if (length === 0 || (opening === '$' && code !== null && code >= 48 && code <= 57)) return nok(code);
        effects.exit(type);
        return ok(code);
      };
      return start;
    },
  });
  (data.micromarkExtensions ??= []).push({
    text: {
      36: delimited('$', '$', 'hbsInlineMath'),
      92: [delimited('\\(', '\\)', 'hbsInlineMath'), delimited('\\[', '\\]', 'hbsDisplayMath')],
      61: delimited('==', '==', 'hbsHighlight'),
    },
  });
  const enterMath = function (token) {
    const raw = this.sliceSerialize(token);
    const value = raw.slice(raw.startsWith('$') ? 1 : 2, raw.startsWith('$') ? -1 : -2);
    const node = {
      type: token.type === 'hbsDisplayMath' ? 'math' : 'inlineMath',
      value,
      displayInline: token.type === 'hbsDisplayMath',
    };
    this.enter(node, token);
    this.exit(token);
  };
  (data.fromMarkdownExtensions ??= []).push({
    transforms: [tree => {
      const visit = node => {
        if (!('children' in node) || !Array.isArray(node.children)) return;
        for (let index = 0; index < node.children.length; index += 1) {
          const child = node.children[index];
          const text = child.type === 'link' && child.children?.length === 1 && child.children[0].type === 'text' ? child.children[0] : undefined;
          const source = text?.value;
          const literal = !child.position || (child.position.start.offset !== undefined && child.position.end.offset !== undefined
            && child.position.end.offset - child.position.start.offset === source?.length);
          const boundary = source ? unmatchedLinkClosingOffset(source) : -1;
          if (child.type === 'link' && source && text && literal && boundary > 0 && /^(?:https?:\/\/|www\.)/iu.test(source)
            && (child.url === source || child.url === `http://${source}`)) {
            const end = child.position?.end;
            const start = child.position?.start;
            const split = start ? { line: start.line, column: start.column + boundary, ...(start.offset === undefined ? {} : { offset: start.offset + boundary }) } : undefined;
            const suffix = { type: 'text', value: source.slice(boundary), ...(split && end ? { position: { start: split, end } } : {}) };
            child.url = child.url.slice(0, child.url.length - suffix.value.length);
            text.value = source.slice(0, boundary);
            if (split && child.position) child.position.end = split;
            if (split && text.position) text.position.end = split;
            node.children.splice(index + 1, 0, suffix);
            index += 1;
          } else {
            visit(child);
          }
        }
      };
      visit(tree);
    }],
    enter: {
      hbsInlineMath: enterMath,
      hbsDisplayMath: enterMath,
      hbsHighlight(token) {
        const raw = this.sliceSerialize(token);
        const value = raw.slice(2, -2);
        this.enter({ type: 'hbsHighlight', value }, token);
        this.exit(token);
      },
    },
  });
}

const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkFriendly)
  .use(remarkCjkStrikethrough)
  .use(remarkMath, { singleDollarTextMath: false })
  .use(remarkRichPluginSyntax);

export function hasRichBlockSyntax(text) {
  if (typeof text !== 'string') return false;
  return /```|~~~|\$\$|\\\[|\\\(/u.test(text);
}

export function isPlainTextParagraphs(text, expectedCount) {
  if (typeof text !== 'string') return false;
  const paragraphs = parser.parse(text).children;
  return paragraphs.length === expectedCount
    && paragraphs.every(node => node.type === 'paragraph' && node.children.every(piece => piece.type === 'text'));
}

const TAG_MAP = {
  paragraph: 'p',
  emphasis: 'em',
  strong: 'strong',
  delete: 'del',
  blockquote: 'blockquote',
  listItem: 'li',
  table: 'table',
  tableRow: 'tr',
  tableCell: 'td',
  break: 'br',
  thematicBreak: 'hr',
};

const ALERT_TITLES = {
  note: t => t('说明', 'Note'),
  tip: t => t('提示', 'Tip'),
  important: t => t('重要', 'Important'),
  warning: t => t('警告', 'Warning'),
  caution: t => t('注意', 'Caution'),
};

function parseFileCandidate(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value || value.length > 512 || /[\r\n\0<>|*?"]/u.test(value)) return null;
  if (/^(?:https?|mailto|data|javascript|blob|hbs-extension|hbs-media):/iu.test(value)) return null;

  let startLine;
  let endLine;
  const isFileUrl = /^file:\/\//iu.test(value);
  if (isFileUrl) {
    try {
      const parsed = new URL(value);
      if (parsed.hash) {
        const hashMatch = /^#L(\d+)(?:-L?(\d+))?$/iu.exec(parsed.hash);
        if (hashMatch) {
          startLine = Number(hashMatch[1]);
          if (hashMatch[2]) endLine = Number(hashMatch[2]);
        }
      }
      let decoded = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:\//u.test(decoded)) decoded = decoded.slice(1);
      value = decoded;
    } catch {
      return null;
    }
  } else {
    const suffixMatch = FILE_REF_SUFFIX_RE.exec(value);
    if (suffixMatch?.[1]) {
      value = suffixMatch[1];
      const s = Number(suffixMatch[2] ?? suffixMatch[4]);
      const e = Number(suffixMatch[3] ?? suffixMatch[5]);
      if (Number.isSafeInteger(s) && s >= 1) startLine = s;
      if (Number.isSafeInteger(e) && e >= (startLine ?? 1)) endLine = e;
    }
  }

  value = value.trim();
  if (!value || value.startsWith('#') || value.includes('..')) return null;
  if (!isFileUrl && !FILE_EXT_CANDIDATE_RE.test(value)) return null;
  if (!isFileUrl && /\s/u.test(value) && !/^[A-Za-z]:[\\/]/u.test(value)) return null;
  return {
    candidate: value,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function sourceDomainLabel(source) {
  const raw = String(source?.domain ?? '').replace(/^www\./iu, '').trim();
  if (raw) return raw;
  try {
    return new URL(source.url).hostname.replace(/^www\./iu, '');
  } catch {
    return 'web';
  }
}

function createSourceFavicon(source, size = 14) {
  const domain = sourceDomainLabel(source);
  const host = domain.split(':')[0];
  const publicHost = /\.[a-z]{2,}$/iu.test(host) && !/\.local$/iu.test(host) && !/^\d+(\.\d+){3}$/u.test(host);
  let hash = 0;
  for (let i = 0; i < domain.length; i += 1) hash = (hash + domain.charCodeAt(i)) % 997;

  const box = makeEl('span', null, 'hbs-rich-source-ico');
  box.style.width = size + 'px';
  box.style.height = size + 'px';

  const fallback = () => {
    box.replaceChildren();
    if (publicHost) {
      const badge = makeEl('span', (domain.slice(0, 1) || '?').toUpperCase(), 'hbs-rich-source-letter');
      badge.style.background = SOURCE_PALETTE[hash % SOURCE_PALETTE.length];
      badge.style.fontSize = Math.max(8, Math.round(size * 0.62)) + 'px';
      box.append(badge);
    } else {
      box.append(svgIcon('globe', Math.max(10, size - 2)));
    }
  };

  if (typeof source.favicon === 'string' && source.favicon.trim()) {
    const img = document.createElement('img');
    img.src = source.favicon;
    img.alt = '';
    img.width = size;
    img.height = size;
    img.onerror = fallback;
    box.append(img);
  } else {
    fallback();
  }
  return box;
}

let activeHovercard = null;
let hovercardHideTimer = null;

function dismissHovercard(onOverlayChange) {
  clearTimeout(hovercardHideTimer);
  hovercardHideTimer = null;
  if (!activeHovercard) return;
  const { card, trigger } = activeHovercard;
  trigger?.removeAttribute('aria-describedby');
  card.remove();
  activeHovercard = null;
  onOverlayChange?.(false);
}

function showSourceHovercard(trigger, sources, opts) {
  clearTimeout(hovercardHideTimer);
  if (activeHovercard?.trigger === trigger) return;
  dismissHovercard(opts.onOverlayChange);
  const cardId = 'hbs-rich-hovercard-' + Math.random().toString(36).slice(2, 9);
  const card = makeEl('div', null, 'hbs-rich-hovercard');
  card.id = cardId;
  card.setAttribute('role', 'tooltip');
  for (const item of sources) {
    const row = makeEl('div', null, 'hbs-rich-hovercard-item');
    const head = makeEl('div', null, 'hbs-rich-hovercard-head');
    head.append(createSourceFavicon(item.source, 14), makeEl('span', sourceDomainLabel(item.source), 'hbs-rich-hovercard-domain'));
    row.append(head, makeEl('strong', item.source.title || sourceDomainLabel(item.source), 'hbs-rich-hovercard-title'));
    if (item.source.snippet) row.append(makeEl('p', item.source.snippet, 'hbs-rich-hovercard-snippet'));
    card.append(row);
  }
  card.addEventListener('pointerenter', () => { clearTimeout(hovercardHideTimer); });
  card.addEventListener('pointerleave', () => {
    hovercardHideTimer = setTimeout(() => dismissHovercard(opts.onOverlayChange), 140);
  });
  document.body.append(card);
  const rect = trigger.getBoundingClientRect();
  const w = Math.min(280, Math.max(180, window.innerWidth - 16));
  const left = Math.max(8, Math.min(rect.left - 8, window.innerWidth - w - 8));
  const cardHeight = card.offsetHeight || 84;
  const top = rect.bottom + cardHeight + 12 < window.innerHeight ? rect.bottom + 6 : Math.max(8, rect.top - cardHeight - 6);
  card.style.left = left + 'px';
  card.style.top = top + 'px';
  trigger.setAttribute('aria-describedby', cardId);
  activeHovercard = { card, trigger };
  opts.onOverlayChange?.(true);
}

function scheduleHideHovercard(onOverlayChange) {
  clearTimeout(hovercardHideTimer);
  hovercardHideTimer = setTimeout(() => dismissHovercard(onOverlayChange), 140);
}

function renderCodeBlock(value, lang, opts) {
  const t = opts.t ?? (zh => zh);
  const normalizedLang = String(lang ?? '').trim().toLowerCase();
  const isPlain = PLAIN_TEXT_LANGS.has(normalizedLang);
  const isDiff = normalizedLang === 'diff' || normalizedLang === 'patch';
  const tokenized = tokenizeCodeLines(value, lang);
  const totalLines = tokenized.length;
  const shouldFold = totalLines > CODE_FOLD_THRESHOLD;
  let wrapped = isPlain ? true : readSavedCodeWrap();
  let folded = shouldFold;

  const wrap = makeEl('div', null, 'hbs-rich-code md-code-block');
  wrap.dataset.wrap = String(wrapped);
  wrap.dataset.folded = String(folded);
  if (isPlain) wrap.dataset.plain = 'true';
  if (isDiff) wrap.dataset.diff = 'true';

  const head = makeEl('div', null, 'hbs-rich-code-head md-code-head');
  const labelText = isPlain ? t('纯文本', 'Plain text') : normalizedLang;
  head.append(makeEl('span', labelText, 'hbs-rich-code-lang md-code-lang'));

  const actions = makeEl('div', null, 'hbs-rich-code-actions');
  const wrapBtn = makeEl('button', null, 'hbs-rich-code-btn');
  wrapBtn.type = 'button';
  wrapBtn.setAttribute('aria-label', t('自动换行', 'Toggle word wrap'));
  wrapBtn.setAttribute('aria-pressed', String(wrapped));
  wrapBtn.title = t('自动换行', 'Toggle word wrap');
  wrapBtn.append(svgIcon('wrap', 13));
  wrapBtn.onclick = () => {
    wrapped = !wrapped;
    wrap.dataset.wrap = String(wrapped);
    wrapBtn.setAttribute('aria-pressed', String(wrapped));
    if (!isPlain) writeSavedCodeWrap(wrapped);
  };

  let copyTimer;
  const copyBtn = makeEl('button', null, 'hbs-rich-code-btn md-code-copy');
  copyBtn.type = 'button';
  copyBtn.setAttribute('aria-label', t('复制代码', 'Copy code'));
  const resetCopy = () => copyBtn.replaceChildren(svgIcon('copy', 13), makeEl('span', t('复制', 'Copy')));
  resetCopy();
  copyBtn.onclick = async () => {
    await opts.onCopy?.(value);
    copyBtn.replaceChildren(svgIcon('check', 13), makeEl('span', t('已复制', 'Copied')));
    clearTimeout(copyTimer);
    copyTimer = setTimeout(resetCopy, 1600);
  };

  actions.append(wrapBtn, copyBtn);
  head.append(actions);

  const pre = makeEl('pre', null, 'hbs-rich-code-pre');
  const code = makeEl('code', null, 'hbs-rich-code-body');
  const renderRows = () => {
    code.replaceChildren();
    const visible = folded ? tokenized.slice(0, CODE_FOLD_PREVIEW_LINES) : tokenized;
    for (let i = 0; i < visible.length; i += 1) {
      const row = makeEl('span', null, 'hbs-rich-code-line');
      const parts = visible[i];
      if (isDiff && parts.length) {
        const firstText = parts[0]?.text ?? '';
        if (firstText.startsWith('+++') || firstText.startsWith('---') || firstText.startsWith('@@')) {
          row.classList.add('hbs-rich-code-line--hunk');
        } else if (firstText.startsWith('+')) {
          row.classList.add('hbs-rich-code-line--add');
        } else if (firstText.startsWith('-')) {
          row.classList.add('hbs-rich-code-line--del');
        }
      }
      if (!parts.length || (parts.length === 1 && parts[0].text === '')) {
        row.append(document.createTextNode('\n'));
      } else {
        for (const part of parts) {
          if (part.token === 'plain') row.append(document.createTextNode(part.text));
          else row.append(makeEl('span', part.text, 'tok-' + part.token));
        }
        if (i < visible.length - 1) row.append(document.createTextNode('\n'));
      }
      code.append(row);
    }
  };
  renderRows();
  pre.append(code);
  wrap.append(head, pre);

  if (shouldFold) {
    const foldBtn = makeEl('button', null, 'hbs-rich-code-fold');
    foldBtn.type = 'button';
    const syncFold = () => {
      foldBtn.setAttribute('aria-expanded', String(!folded));
      foldBtn.replaceChildren(
        svgIcon(folded ? 'down' : 'up', 13),
        makeEl('span', folded ? t('展开全部 ' + totalLines + ' 行', 'Show all ' + totalLines + ' lines') : t('收起代码', 'Collapse')),
      );
    };
    syncFold();
    foldBtn.onclick = () => {
      folded = !folded;
      wrap.dataset.folded = String(folded);
      renderRows();
      syncFold();
    };
    wrap.append(foldBtn);
  }

  return wrap;
}

function renderMathNode(latex, displayMode, opts) {
  const t = opts.t ?? (zh => zh);
  const rendered = makeEl(displayMode ? 'div' : 'span', null, displayMode ? 'hbs-rich-math-scroll' : 'hbs-rich-math-inline');
  try {
    katex.render(latex, rendered, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
    });
  } catch {
    rendered.textContent = latex;
  }
  if (!displayMode) return rendered;

  const box = makeEl('div', null, 'hbs-rich-math-block');
  let copyTimer;
  const copyBtn = makeEl('button', null, 'hbs-rich-math-copy');
  copyBtn.type = 'button';
  copyBtn.setAttribute('aria-label', t('复制公式源码', 'Copy LaTeX source'));
  copyBtn.title = t('复制公式源码', 'Copy LaTeX source');
  copyBtn.append(svgIcon('copy', 13));
  copyBtn.onclick = async () => {
    await opts.onCopy?.(latex.trim());
    copyBtn.replaceChildren(svgIcon('check', 13));
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copyBtn.replaceChildren(svgIcon('copy', 13)), 1600);
  };
  box.append(rendered, copyBtn);
  return box;
}

function buildCitationIndex(sources, citations) {
  const byId = new Map();
  const order = [];
  for (const src of sources ?? []) {
    if (!src || typeof src.id !== 'string' || byId.has(src.id)) continue;
    const entry = { source: src, number: order.length + 1 };
    byId.set(src.id, entry);
    order.push(entry);
  }
  const markersByOffset = new Map();
  for (const span of citations ?? []) {
    if (!span || !Number.isSafeInteger(span.endOffset) || !Array.isArray(span.sourceIds)) continue;
    const entries = span.sourceIds.map(id => byId.get(id)).filter(Boolean);
    if (!entries.length) continue;
    const bucket = markersByOffset.get(span.endOffset) ?? [];
    for (const entry of entries) {
      if (!bucket.some(existing => existing.source.id === entry.source.id)) bucket.push(entry);
    }
    markersByOffset.set(span.endOffset, bucket);
  }
  const sortedOffsets = [...markersByOffset.keys()].sort((a, b) => a - b);
  return { order, markersByOffset, sortedOffsets };
}

function createCitationSup(entry, opts) {
  const t = opts.t ?? (zh => zh);
  const sup = makeEl('sup', null, 'hbs-rich-citation-sup');
  const btn = makeEl('button', String(entry.number), 'hbs-rich-citation');
  btn.type = 'button';
  btn.setAttribute('aria-label', t('来源 ' + entry.number + '：' + (entry.source.title || sourceDomainLabel(entry.source)), 'Source ' + entry.number + ': ' + (entry.source.title || sourceDomainLabel(entry.source))));
  btn.addEventListener('pointerenter', () => showSourceHovercard(btn, [entry], opts));
  btn.addEventListener('pointerleave', () => scheduleHideHovercard(opts.onOverlayChange));
  btn.addEventListener('focus', () => showSourceHovercard(btn, [entry], opts));
  btn.addEventListener('blur', () => scheduleHideHovercard(opts.onOverlayChange));
  btn.onclick = event => {
    event.preventDefault();
    dismissHovercard(opts.onOverlayChange);
    if (!entry.source.openable) {
      opts.onNotice?.(t('该来源地址已脱敏，不能打开原始页面。', 'This source URL is redacted and cannot be opened.'));
      return;
    }
    void Promise.resolve(opts.onOpenLink?.(entry.source.url, { preferBuiltin: true }));
  };
  btn.oncontextmenu = event => {
    if (!entry.source.openable || !opts.onLinkContextMenu) return;
    event.preventDefault();
    dismissHovercard(opts.onOverlayChange);
    opts.onLinkContextMenu(btn, entry.source.url, event);
  };
  sup.append(btn);
  return sup;
}

function appendTextWithCitations(parent, textNode, citationState, opts) {
  const value = textNode.value ?? '';
  const start = textNode.position?.start?.offset;
  const end = textNode.position?.end?.offset;
  if (!citationState.sortedOffsets.length || typeof start !== 'number' || typeof end !== 'number') {
    parent.append(document.createTextNode(value));
    return;
  }
  const hits = citationState.sortedOffsets.filter(offset => !citationState.emitted.has(offset) && offset >= start && offset <= end);
  if (!hits.length) {
    parent.append(document.createTextNode(value));
    return;
  }
  let cursor = 0;
  for (const offset of hits) {
    citationState.emitted.add(offset);
    const local = Math.max(cursor, Math.min(value.length, offset - start));
    if (local > cursor) parent.append(document.createTextNode(value.slice(cursor, local)));
    for (const entry of citationState.markersByOffset.get(offset) ?? []) {
      parent.append(createCitationSup(entry, opts));
    }
    cursor = local;
  }
  if (cursor < value.length) parent.append(document.createTextNode(value.slice(cursor)));
}

function createFilePill(ref, range, customLabel, opts) {
  const t = opts.t ?? (zh => zh);
  const cat = classifyFileCategory(ref.displayName, ref.mimeType);
  const meta = FILE_CATEGORY_ICONS[cat] ?? FILE_CATEGORY_ICONS.generic;
  const lineSuffix = range?.startLine
    ? ':' + range.startLine + (range.endLine && range.endLine !== range.startLine ? '-' + range.endLine : '')
    : '';
  const pill = makeEl('button', null, 'hbs-rich-file-pill');
  pill.type = 'button';
  pill.dataset.candidate = ref.candidate;
  pill.dataset.tone = meta.tone;
  const sizeText = formatFileBytes(ref.byteLength);
  pill.title = [ref.displayPath + lineSuffix, sizeText].filter(Boolean).join(' · ');
  pill.setAttribute('aria-label', t('预览文件 ' + ref.displayName + lineSuffix, 'Preview file ' + ref.displayName + lineSuffix));

  const ico = makeEl('span', null, 'hbs-rich-file-ico');
  ico.dataset.tone = meta.tone;
  ico.append(svgIcon(meta.icon, 13));
  const label = makeEl('span', (customLabel && customLabel !== ref.candidate ? customLabel : ref.displayName) + lineSuffix, 'hbs-rich-file-label');
  pill.append(ico, label);

  pill.onclick = event => {
    event.preventDefault();
    void Promise.resolve(opts.onActFileReference?.(ref, 'preview', range));
  };
  pill.oncontextmenu = event => {
    if (!opts.onFileContextMenu) return;
    event.preventDefault();
    opts.onFileContextMenu(pill, ref, range, event);
  };
  return pill;
}

function renderSourcesStrip(order, opts) {
  if (!order.length) return null;
  const t = opts.t ?? (zh => zh);
  const strip = makeEl('div', null, 'hbs-rich-sources');
  strip.append(makeEl('span', t('来源', 'Sources'), 'hbs-rich-sources-label'));
  const shown = order.slice(0, 6);
  for (const entry of shown) {
    const chip = makeEl('button', null, 'hbs-rich-source-chip');
    chip.type = 'button';
    chip.title = [entry.source.title, entry.source.snippet || entry.source.url].filter(Boolean).join('\n');
    chip.append(createSourceFavicon(entry.source, 12), makeEl('span', entry.source.title || sourceDomainLabel(entry.source), 'hbs-rich-source-name'));
    chip.onclick = event => {
      event.preventDefault();
      if (!entry.source.openable) {
        opts.onNotice?.(t('该来源地址已脱敏，不能打开原始页面。', 'This source URL is redacted and cannot be opened.'));
        return;
      }
      void Promise.resolve(opts.onOpenLink?.(entry.source.url, { preferBuiltin: true }));
    };
    chip.oncontextmenu = event => {
      if (!entry.source.openable || !opts.onLinkContextMenu) return;
      event.preventDefault();
      opts.onLinkContextMenu(chip, entry.source.url, event);
    };
    strip.append(chip);
  }
  if (order.length > shown.length) {
    const more = makeEl('button', '+' + (order.length - shown.length), 'hbs-rich-source-more');
    more.type = 'button';
    more.setAttribute('aria-label', t('查看全部 ' + order.length + ' 个来源', 'Show all ' + order.length + ' sources'));
    more.onclick = () => opts.onShowAllSources?.(order.map(item => item.source));
    strip.append(more);
  }
  return strip;
}

export function renderRichMarkdown(text, opts = {}) {
  const t = opts.t ?? (zh => zh);
  const sourceText = String(text ?? '');
  const root = parser.parse(sourceText);
  const definitions = new Map(root.children.filter(x => x.type === 'definition').map(x => [x.identifier, x.url]));
  const citationIndex = buildCitationIndex(opts.sources, opts.citations);
  const citationState = { ...citationIndex, emitted: new Set() };
  const fileSlots = [];
  const isDisplayMathNode = node => Boolean(
    node && (
      node.type === 'math'
      || node.displayInline
      || (node.type === 'inlineMath'
        && typeof node.position?.start?.offset === 'number'
        && sourceText.slice(node.position.start.offset, node.position.start.offset + 2) === '$$')
    ),
  );

  const registerFileSlot = (placeholder, parsed, customLabel) => {
    if (!parsed || !opts.resolveFileReferences) return;
    const uniqueCount = new Set(fileSlots.map(slot => slot.parsed.candidate)).size;
    if (uniqueCount >= MAX_FILE_CANDIDATES && !fileSlots.some(slot => slot.parsed.candidate === parsed.candidate)) return;
    fileSlots.push({ placeholder, parsed, customLabel });
  };

  const tryBuildGitHubAlert = node => {
    const first = node.children?.[0];
    if (!first || first.type !== 'paragraph' || !first.children?.length) return null;
    const firstChild = first.children[0];
    if (firstChild.type !== 'text') return null;
    const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|\s+|$)/iu.exec(firstChild.value);
    if (!match) return null;
    const kind = match[1].toLowerCase();
    const remainder = firstChild.value.slice(match[0].length);
    const box = makeEl('aside', null, 'md-alert');
    box.dataset.alert = kind;
    box.append(makeEl('div', ALERT_TITLES[kind]?.(t) ?? kind.toUpperCase(), 'md-alert-title'));
    const body = makeEl('div', null, 'md-alert-body');
    const firstRest = remainder
      ? [{ ...firstChild, value: remainder, position: undefined }, ...first.children.slice(1)]
      : first.children.slice(1);
    if (firstRest.length) {
      const p = makeEl('p');
      for (const child of firstRest) p.append(renderNode(child));
      body.append(p);
    }
    for (const child of node.children.slice(1)) body.append(renderNode(child));
    box.append(body);
    return box;
  };

  const renderNode = node => {
    if (!node) return document.createDocumentFragment();
    if (node.type === 'text') {
      const frag = document.createDocumentFragment();
      appendTextWithCitations(frag, node, citationState, opts);
      return frag;
    }
    if (node.type === 'html') return document.createTextNode(node.value);
    if (node.type === 'code') {
      const language = node.lang?.toLowerCase();
      if ((language === 'chart' || language === 'mermaid') && opts.renderBlock) {
        const figure = makeEl('figure', null, 'hbs-rich-figure');
        const details = makeEl('details');
        const summary = makeEl('summary', t('查看源码', 'View source'));
        details.append(summary, renderCodeBlock(node.value, node.lang, opts));
        figure.append(details);
        let generation = 0;
        const refresh = async () => {
          const request = ++generation;
          try {
            const image = await opts.renderBlock(language, node.value);
            if (generation !== request) return;
            if (!(image instanceof HTMLImageElement)) throw new Error('Invalid block image');
            figure.querySelector(':scope > img')?.remove();
            figure.prepend(image);
          } catch {
            if (generation === request) details.open = true;
          }
        };
        opts.onRichFigure?.(figure, refresh);
        queueMicrotask(() => { if (!generation) void refresh(); });
        return figure;
      }
      return renderCodeBlock(node.value, node.lang, opts);
    }
    if (node.type === 'math' || node.type === 'inlineMath') {
      return renderMathNode(node.value, isDisplayMathNode(node), opts);
    }
    if (node.type === 'paragraph' && node.children?.length === 1 && isDisplayMathNode(node.children[0])) {
      return renderNode(node.children[0]);
    }
    if (node.type === 'hbsHighlight') {
      return makeEl('mark', node.value, 'hbs-rich-mark');
    }
    if (node.type === 'inlineCode') {
      const codeEl = makeEl('code', node.value);
      const parsed = parseFileCandidate(node.value);
      if (parsed) registerFileSlot(codeEl, parsed, null);
      return codeEl;
    }
    if (node.type === 'blockquote') {
      const alert = tryBuildGitHubAlert(node);
      if (alert) return alert;
    }
    if (node.type === 'table') {
      const wrap = makeEl('div', null, 'md-table-wrap');
      const table = makeEl('table');
      const rows = node.children ?? [];
      if (rows.length) {
        const thead = makeEl('thead');
        const headTr = makeEl('tr');
        for (const cell of rows[0].children ?? []) {
          const th = makeEl('th');
          for (const child of cell.children ?? []) th.append(renderNode(child));
          headTr.append(th);
        }
        thead.append(headTr);
        table.append(thead);
      }
      if (rows.length > 1) {
        const tbody = makeEl('tbody');
        for (const row of rows.slice(1)) {
          const tr = makeEl('tr');
          for (const cell of row.children ?? []) {
            const td = makeEl('td');
            for (const child of cell.children ?? []) td.append(renderNode(child));
            tr.append(td);
          }
          tbody.append(tr);
        }
        table.append(tbody);
      }
      wrap.append(table);
      return wrap;
    }

    const dest = node.url ?? definitions.get(node.identifier);
    if (node.type === 'image' || node.type === 'imageReference') {
      if (typeof dest === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/iu.test(dest)) {
        const img = makeEl('img');
        img.src = dest;
        img.alt = node.alt ?? '';
        const openInline = makeEl('button', null, 'md-inline-image');
        openInline.type = 'button';
        openInline.title = node.alt || t('点击查看大图', 'Click to inspect image');
        openInline.onclick = () => { void Promise.resolve(opts.onOpenInlineImage?.(dest, node.alt ?? '')); };
        openInline.append(img);
        return openInline;
      }
      if (typeof dest === 'string' && /^https?:\/\//iu.test(dest)) {
        const btn = makeEl('button', node.alt || t('查看图片', 'View image'), 'link');
        btn.type = 'button';
        btn.onclick = () => { void Promise.resolve(opts.onOpenLink?.(dest, { preferBuiltin: true })); };
        return btn;
      }
      return makeEl('span', node.alt ?? '');
    }

    if (node.type === 'link' || node.type === 'linkReference') {
      if (typeof dest === 'string' && /^https?:\/\//iu.test(dest)) {
        const a = makeEl('a');
        a.href = dest;
        a.onclick = event => {
          event.preventDefault();
          void Promise.resolve(opts.onOpenLink?.(dest, { preferBuiltin: true }));
        };
        a.oncontextmenu = event => {
          if (!opts.onLinkContextMenu) return;
          event.preventDefault();
          opts.onLinkContextMenu(a, dest, event);
        };
        for (const child of node.children ?? []) a.append(renderNode(child));
        return a;
      }
      const parsedFile = typeof dest === 'string' ? parseFileCandidate(dest) : null;
      const span = makeEl('span');
      for (const child of node.children ?? []) span.append(renderNode(child));
      if (parsedFile) {
        registerFileSlot(span, parsedFile, span.textContent?.trim() || null);
      }
      return span;
    }

    const tag = node.type === 'heading'
      ? 'h' + node.depth
      : node.type === 'list'
        ? (node.ordered ? 'ol' : 'ul')
        : TAG_MAP[node.type];
    const out = tag ? makeEl(tag) : document.createDocumentFragment();
    if (tag === 'ol' && node.start) out.start = node.start;
    for (const child of node.children ?? []) out.append(renderNode(child));
    return out;
  };

  const frag = renderNode(root);

  // Emit any remaining citation markers whose offset fell after the last text node.
  const trailing = citationState.sortedOffsets.filter(offset => !citationState.emitted.has(offset));
  if (trailing.length) {
    const lastBlock = frag.lastElementChild;
    const host = lastBlock && lastBlock.tagName === 'P' ? lastBlock : frag;
    for (const offset of trailing) {
      citationState.emitted.add(offset);
      for (const entry of citationState.markersByOffset.get(offset) ?? []) {
        host.append(createCitationSup(entry, opts));
      }
    }
  }

  const sourcesStrip = renderSourcesStrip(citationIndex.order, opts);
  if (sourcesStrip) frag.append(sourcesStrip);

  if (fileSlots.length && opts.resolveFileReferences) {
    const candidates = [...new Set(fileSlots.map(slot => slot.parsed.candidate))];
    const cacheKey = opts.cacheKey ? opts.cacheKey + '\0' + candidates.join('\0') : null;
    const applyResolved = list => {
      if (!Array.isArray(list)) return;
      const byCandidate = new Map(list.filter(item => item?.resolved === true).map(item => [item.candidate, item]));
      for (const slot of fileSlots) {
        const ref = byCandidate.get(slot.parsed.candidate);
        if (!ref || !slot.placeholder.isConnected) continue;
        const range = slot.parsed.startLine !== undefined
          ? { startLine: slot.parsed.startLine, ...(slot.parsed.endLine !== undefined ? { endLine: slot.parsed.endLine } : {}) }
          : undefined;
        slot.placeholder.replaceWith(createFilePill(ref, range, slot.customLabel, opts));
      }
    };
    const cached = cacheKey && fileResolveCache.get(cacheKey);
    if (cached) {
      queueMicrotask(() => applyResolved(cached));
    } else {
      void Promise.resolve(opts.resolveFileReferences(candidates)).then(list => {
        if (cacheKey && Array.isArray(list)) {
          if (fileResolveCache.size >= MAX_FILE_CACHE_ENTRIES) {
            const firstKey = fileResolveCache.keys().next().value;
            if (firstKey !== undefined) fileResolveCache.delete(firstKey);
          }
          fileResolveCache.set(cacheKey, list);
        }
        applyResolved(list);
      }).catch(() => { /* Keep plain text fallback on lookup error. */ });
    }
  }

  return frag;
}
