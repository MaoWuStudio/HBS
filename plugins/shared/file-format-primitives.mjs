// SPDX-License-Identifier: MPL-2.0
// Framework-agnostic file format classification, SVG icon metadata and syntax tokenization
// shared by bundled HBS workbench plugins (zero React, zero emoji literals).

const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|qt|m4v|mkv|ogv|avi|wmv|flv|mpg|mpeg|3gp|3g2|asf|rm|rmvb|m2ts|vob)$/iu;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|oga|flac|opus|weba|aif|aiff|caf|wma|amr|ape|mka|ra)$/iu;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/iu;
const IMAGE_MIME_RE = /^image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/iu;
const PDF_EXT_RE = /\.pdf$/iu;
const WORD_EXT_RE = /\.(?:docx?|odt|rtf)$/iu;
const EXCEL_EXT_RE = /\.(?:xlsx?|ods|csv|tsv)$/iu;
const PPT_EXT_RE = /\.(?:pptx?|odp|key)$/iu;
const ARCHIVE_EXT_RE = /\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar)$/iu;
const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/iu;
const DATA_EXT_RE = /\.(?:json|jsonc|jsonl|ya?ml|toml|xml|ini|cfg|conf|env|sql|graphql|ipynb)$/iu;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|kts|c|cpp|cc|cxx|h|hpp|cs|rb|php|swift|scala|css|scss|less|html?|svg|sh|bash|zsh|ps1|bat|cmd|lua|r|dart|vue|svelte|diff|patch)$/iu;
const TEXT_EXT_RE = /\.(?:txt|log)$/iu;

export function normalizeMime(mimeType) {
  return String(mimeType ?? '').trim().toLowerCase().split(';')[0].trim();
}

export function classifyFileCategory(name, mimeType) {
  const safeName = String(name ?? '');
  const mime = normalizeMime(mimeType);
  if (mime === 'image/svg+xml' || /\.svg$/iu.test(safeName)) return 'code';
  if (IMAGE_MIME_RE.test(mime) || IMAGE_EXT_RE.test(safeName)) return 'image';
  if (mime.startsWith('video/') || VIDEO_EXT_RE.test(safeName)) return 'video';
  if (mime.startsWith('audio/') || AUDIO_EXT_RE.test(safeName)) return 'audio';
  if (mime === 'application/pdf' || PDF_EXT_RE.test(safeName)) return 'pdf';
  if (WORD_EXT_RE.test(safeName) || /wordprocessingml|msword/iu.test(mime)) return 'word';
  if (EXCEL_EXT_RE.test(safeName) || /spreadsheetml|ms-excel|text\/csv|tab-separated/iu.test(mime)) return 'excel';
  if (PPT_EXT_RE.test(safeName) || /presentationml|ms-powerpoint/iu.test(mime)) return 'ppt';
  if (ARCHIVE_EXT_RE.test(safeName) || /zip|x-tar|gzip|7z|rar/iu.test(mime)) return 'archive';
  if (MARKDOWN_EXT_RE.test(safeName) || mime === 'text/markdown') return 'markdown';
  if (DATA_EXT_RE.test(safeName) || /^application\/(?:json|ld\+json|yaml|x-yaml|toml|xml|sql)/iu.test(mime)) return 'data';
  if (CODE_EXT_RE.test(safeName) || /^application\/(?:javascript|ecmascript|typescript|x-sh)/iu.test(mime)) return 'code';
  if (TEXT_EXT_RE.test(safeName) || mime.startsWith('text/')) return 'text';
  return 'generic';
}

export function isPlayableMediaCategory(category) {
  return category === 'image' || category === 'video' || category === 'audio';
}

export function splitFileName(name) {
  const safe = String(name ?? '').split(/[\\/]/u).pop() ?? String(name ?? '');
  const dot = safe.lastIndexOf('.');
  if (dot <= 0 || dot >= safe.length - 1 || safe.length - dot > 10) {
    return { stem: safe, ext: '', extBadge: '' };
  }
  const rawExt = safe.slice(dot + 1).trim().toUpperCase();
  const extBadge = rawExt.length <= 8 && /^[A-Z0-9+-]+$/u.test(rawExt) ? rawExt : '';
  return { stem: safe.slice(0, dot), ext: safe.slice(dot), extBadge };
}

export function formatFileBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mib = bytes / (1024 * 1024);
  return `${mib >= 10 ? Math.round(mib) : mib.toFixed(1)} MB`;
}

export const FILE_CATEGORY_ICONS = Object.freeze({
  image: { icon: 'image', tone: 'media' },
  video: { icon: 'video', tone: 'media' },
  audio: { icon: 'music', tone: 'media' },
  pdf: { icon: 'file', tone: 'pdf' },
  word: { icon: 'text', tone: 'doc' },
  excel: { icon: 'table', tone: 'sheet' },
  ppt: { icon: 'layers', tone: 'slide' },
  archive: { icon: 'archive', tone: 'archive' },
  code: { icon: 'code', tone: 'code' },
  data: { icon: 'code', tone: 'data' },
  markdown: { icon: 'text', tone: 'doc' },
  text: { icon: 'text', tone: 'neutral' },
  generic: { icon: 'file', tone: 'neutral' },
});

const CODE_KEYWORDS = new Set([
  'import', 'from', 'export', 'default', 'as', 'type', 'interface', 'const', 'let', 'var',
  'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
  'continue', 'new', 'await', 'async', 'class', 'extends', 'implements', 'try', 'catch',
  'finally', 'throw', 'void', 'null', 'undefined', 'true', 'false', 'in', 'of', 'typeof',
  'def', 'elif', 'pass', 'lambda', 'with', 'yield', 'None', 'True', 'False', 'and', 'or', 'not',
  'fn', 'pub', 'struct', 'enum', 'impl', 'trait', 'match', 'mut', 'use', 'mod', 'crate', 'self',
  'package', 'func', 'go', 'defer', 'chan', 'map', 'range', 'select', 'where', 'join', 'from',
  'insert', 'into', 'update', 'set', 'delete', 'create', 'table', 'order', 'group', 'by', 'limit',
  'then', 'fi', 'done', 'esac', 'local', 'readonly', 'echo', 'exit',
]);

function normalizeCodeLang(lang) {
  const lower = String(lang ?? '').trim().toLowerCase();
  if (['js', 'jsx', 'mjs', 'cjs', 'javascript'].includes(lower)) return 'js';
  if (['ts', 'tsx', 'mts', 'cts', 'typescript'].includes(lower)) return 'ts';
  if (['py', 'python'].includes(lower)) return 'python';
  if (['rs', 'rust'].includes(lower)) return 'rust';
  if (['go', 'golang'].includes(lower)) return 'go';
  if (['json', 'jsonc', 'jsonl'].includes(lower)) return 'json';
  if (['sh', 'bash', 'zsh', 'shell'].includes(lower)) return 'bash';
  if (['yml', 'yaml'].includes(lower)) return 'yaml';
  if (['sql'].includes(lower)) return 'sql';
  if (['diff', 'patch'].includes(lower)) return 'diff';
  if (['html', 'htm', 'xml', 'svg'].includes(lower)) return 'html';
  if (['css', 'scss', 'less'].includes(lower)) return 'css';
  return lower;
}

export function tokenizeCodeLines(code, rawLang = '') {
  const lang = normalizeCodeLang(rawLang);
  const lines = String(code ?? '').replace(/\r\n/gu, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const hashComment = lang === 'python' || lang === 'bash' || lang === 'yaml';
  const dashComment = lang === 'sql';
  const isJson = lang === 'json';

  return lines.map((line) => {
    if (!line) return [{ text: '', token: 'plain' }];
    if (lang === 'diff') {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
        return [{ text: line, token: 'type' }];
      }
      if (line.startsWith('+')) return [{ text: line, token: 'str' }];
      if (line.startsWith('-')) return [{ text: line, token: 'kw' }];
      return [{ text: line, token: 'plain' }];
    }

    const tokens = [];
    let buf = '';
    const flush = () => {
      if (buf) {
        tokens.push({ text: buf, token: 'plain' });
        buf = '';
      }
    };

    let i = 0;
    while (i < line.length) {
      if (
        (!isJson && line.slice(i, i + 2) === '//')
        || (hashComment && line[i] === '#')
        || (dashComment && line.slice(i, i + 2) === '--')
      ) {
        flush();
        tokens.push({ text: line.slice(i), token: 'cmt' });
        return tokens;
      }

      const ch = line[i];
      if (ch === '"' || (!isJson && (ch === "'" || ch === '`'))) {
        flush();
        let j = i + 1;
        while (j < line.length) {
          if (line[j] === '\\') { j += 2; continue; }
          if (line[j] === ch) break;
          j += 1;
        }
        const segment = line.slice(i, Math.min(j + 1, line.length));
        let after = j + 1;
        while (after < line.length && (line[after] === ' ' || line[after] === '\t')) after += 1;
        const isJsonKey = isJson && line[after] === ':';
        tokens.push({ text: segment, token: isJsonKey ? 'key' : 'str' });
        i = j + 1;
        continue;
      }

      if (/[A-Za-z_$]/u.test(ch)) {
        let j = i;
        while (j < line.length && /[A-Za-z0-9_$-]/u.test(line[j])) j += 1;
        const word = line.slice(i, j);
        flush();
        let after = j;
        while (after < line.length && (line[after] === ' ' || line[after] === '\t')) after += 1;
        if (lang === 'yaml' && line[after] === ':') {
          tokens.push({ text: word, token: 'key' });
        } else if (CODE_KEYWORDS.has(word) || (lang === 'sql' && CODE_KEYWORDS.has(word.toLowerCase()))) {
          tokens.push({ text: word, token: 'kw' });
        } else if (/^[A-Z][A-Za-z0-9_]*$/u.test(word)) {
          tokens.push({ text: word, token: 'type' });
        } else {
          tokens.push({ text: word, token: 'plain' });
        }
        i = j;
        continue;
      }

      if (/[0-9]/u.test(ch)) {
        let j = i;
        while (j < line.length && /[0-9._xXa-fA-FeE]/u.test(line[j])) j += 1;
        flush();
        tokens.push({ text: line.slice(i, j), token: 'num' });
        i = j;
        continue;
      }

      buf += ch;
      i += 1;
    }
    flush();
    return tokens;
  });
}
