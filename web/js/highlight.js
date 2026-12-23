// Zero-dependency XSS-safe Syntax Highlighter & Language Detector for Code Snippets & File Previews

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const EXT_TO_LANG = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python',
  rs: 'rust',
  go: 'go',
  json: 'json', jsonc: 'json',
  html: 'html', htm: 'html', xml: 'html', svg: 'html',
  css: 'css', scss: 'css',
  sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'bash',
  sql: 'sql',
  md: 'markdown', txt: 'text', toml: 'toml', yaml: 'yaml', yml: 'yaml',
};

export function detectLanguageFromFilename(filename) {
  const ext = String(filename || '').split('.').pop()?.toLowerCase() || '';
  return EXT_TO_LANG[ext] || 'text';
}

export function detectLanguageFromContent(text) {
  const s = String(text || '').trim();
  if (!s) return 'text';
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try { JSON.parse(s); return 'json'; } catch {}
  }
  if (/^<!doctype html|^<(html|div|section|script|svg)\b/i.test(s)) return 'html';
  if (/\b(fn\s+\w+|let\s+mut\b|impl\b|pub\s+(struct|enum|fn)|tokio::)/m.test(s)) return 'rust';
  if (/\b(def\s+\w+\s*\(|from\s+\w+\s+import|import\s+\w+|if\s+__name__\s*==)/m.test(s)) return 'python';
  if (/\b(package\s+\w+|func\s+(\([^)]+\)\s*)?\w+\s*\(|fmt\.Print)/m.test(s)) return 'go';
  if (/\b(interface\s+\w+|type\s+\w+\s*=|:\s*(string|number|boolean)\b)/m.test(s)) return 'typescript';
  if (/\b(const|let|function|export\s+(async\s+)?function|=>)\b/m.test(s)) return 'javascript';
  if (/^(SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|CREATE\s+TABLE)\b/im.test(s)) return 'sql';
  if (/^#!\/usr\/bin\/env|^#!\/bin\/(ba)?sh|\b(docker\s+compose|cargo\s+build|npm\s+run)\b/m.test(s)) return 'bash';
  return 'text';
}

export function looksLikeCode(text) {
  const s = String(text || '').trim();
  if (s.split('\n').length < 2 && s.length < 40) return false;
  return detectLanguageFromContent(s) !== 'text' || /[{}();=<>]{3,}|^\s{2,}\S/m.test(s);
}

const TOKEN_RE = new RegExp(
  [
    '(?<comment>\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/|#(?!include|define|\\[).*$|--\\s.*$)',
    '(?<string>"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`)',
    '(?<keyword>\\b(?:async|await|break|case|catch|class|const|continue|crate|def|default|defer|delete|do|else|enum|export|extends|false|finally|fn|for|from|func|function|go|if|impl|import|in|interface|let|loop|match|mod|move|mut|new|null|package|priv|pub|raise|return|select|self|Self|static|struct|super|switch|then|throw|trait|true|try|type|typeof|undefined|unsafe|use|var|where|while|with|yield|SELECT|FROM|WHERE|JOIN|INSERT|UPDATE|DELETE|CREATE|TABLE|ORDER|GROUP|BY|LIMIT)\\b)',
    '(?<number>\\b(?:0x[0-9a-fA-F_]+|\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b)',
    '(?<func>\\b[A-Za-z_][A-Za-z0-9_]*(?=\\s*\\())',
  ].join('|'),
  'gm'
);

export function highlightCodeHtml(code, lang = 'auto') {
  const raw = String(code || '');
  const resolved = lang === 'auto' ? detectLanguageFromContent(raw) : lang;
  if (resolved === 'text') {
    return { lang: 'text', html: escapeHtml(raw) };
  }

  let out = '';
  let lastIdx = 0;
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(raw)) !== null) {
    if (m.index > lastIdx) {
      out += escapeHtml(raw.slice(lastIdx, m.index));
    }
    const token = m[0];
    const g = m.groups || {};
    let cls = 'tok-plain';
    if (g.comment !== undefined) cls = 'tok-comment';
    else if (g.string !== undefined) cls = 'tok-string';
    else if (g.keyword !== undefined) cls = 'tok-kw';
    else if (g.number !== undefined) cls = 'tok-num';
    else if (g.func !== undefined) cls = 'tok-fn';
    out += `<span class="${cls}">${escapeHtml(token)}</span>`;
    lastIdx = m.index + token.length;
  }
  if (lastIdx < raw.length) {
    out += escapeHtml(raw.slice(lastIdx));
  }
  return { lang: resolved, html: out };
}
