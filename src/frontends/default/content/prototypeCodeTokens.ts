// SPDX-License-Identifier: MPL-2.0
// 代码着色与语言名：全库一份。文件 tab、diff、消息里的代码块、文档块渲染读的都是这里。
// 返回 [{ s, c }]：一段文字 + 一个颜色令牌。不做真高亮器，够认出关键字、字符串、注释与类型名。

  const KW = ['import', 'from', 'export', 'interface', 'type', 'const', 'let', 'var', 'function',
    'return', 'if', 'else', 'new', 'await', 'async', 'default', 'extends', 'implements', 'class',
    'void', 'null', 'undefined', 'true', 'false', 'string', 'number', 'boolean', 'as', 'role'];

  export function tokenize(text: string) {
    text = String(text == null ? '' : text);
    const out: { s: string; c: string }[] = [];
    let buf = '';
    const flush = () => { if (buf) { out.push({ s: buf, c: 'var(--text-primary)' }); buf = ''; } };
    let i = 0;
    while (i < text.length) {
      if (text.slice(i, i + 2) === '//') { flush(); out.push({ s: text.slice(i), c: 'var(--text-faint)' }); return out; }
      const ch = text[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        flush();
        let j = i + 1;
        while (j < text.length && text[j] !== ch) j++;
        out.push({ s: text.slice(i, Math.min(j + 1, text.length)), c: 'var(--success)' });
        i = j + 1;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i;
        while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) j++;
        const word = text.slice(i, j);
        flush();
        if (KW.indexOf(word) >= 0) out.push({ s: word, c: 'var(--accent)' });
        else if (/^[A-Z]/.test(word)) out.push({ s: word, c: 'var(--warning-text)' });
        else out.push({ s: word, c: 'var(--text-primary)' });
        i = j;
        continue;
      }
      buf += ch;
      i++;
    }
    flush();
    return out;
  }

  // 语言标识 → 头部写的那个名字。空 = 纯文本（这一类默认换行）
  const NAMES: Record<string, string> = {
    ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript',
    json: 'JSON', css: 'CSS', html: 'HTML', bash: 'bash', sh: 'bash', shell: 'bash',
    toml: 'TOML', yaml: 'YAML', yml: 'YAML', md: 'Markdown', sql: 'SQL',
    py: 'Python', rs: 'Rust', go: 'Go', diff: 'Diff', text: '纯文本'
  };
  export const langName = (l: string) => {
    const k = String(l || '').toLowerCase();
    if (!k) return '纯文本';
    return NAMES[k] || k;
  };
  // 只有代码才着色：纯文本一律单色，免得把散文里的单词标成关键字
  export const isCode = (l: string) => !!String(l || '').trim() && String(l).toLowerCase() !== 'text';
