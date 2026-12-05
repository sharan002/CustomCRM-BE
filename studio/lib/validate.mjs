// Checks a workspace's Studio source (src/) after the agent ran and before it is built.
// Problems are returned as plain sentences: the worker hands them back to the agent for one repair round.
//
// This is a quality gate, not the security boundary: the sandboxed iframe, the separate origin and the CSP on the
// Studio host are what keep a page contained (studio/README.md → Security model).
import fs from 'node:fs';
import path from 'node:path';

export const PAGE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const ICONS = [
  'Members', 'User', 'UserCheck', 'UserCog', 'UserSearch', 'Calendar', 'CalendarCheck', 'Clock', 'Briefcase', 'FileText',
  'Folder', 'Layers', 'ShoppingBag', 'MapPin', 'Target', 'Star', 'Shield', 'ShieldCheck', 'DollarSign', 'Bank', 'Grid',
  'Bell', 'Presentation', 'HardDrive', 'ScheduleTasks', 'BarChart3', 'Eye', 'Link',
];
const ALLOWED_EXT = new Set(['.jsx', '.js', '.json', '.css', '.svg', '.md']);
const MAX_FILES = 150;
const MAX_BYTES = 1.5 * 1024 * 1024;

// APIs that do not work in the sandbox (or bypass the bridge). Reported so the agent replaces them.
const FORBIDDEN = [
  [/\bfetch\s*\(/, 'fetch() is blocked in the sandbox — use the crm bridge'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest is blocked in the sandbox — use the crm bridge'],
  [/\bWebSocket\b/, 'WebSocket is blocked in the sandbox'],
  [/\bEventSource\b/, 'EventSource is blocked in the sandbox'],
  [/\bnavigator\.sendBeacon\b/, 'navigator.sendBeacon is blocked in the sandbox'],
  [/\blocalStorage\b/, 'localStorage does not work in the sandbox — use crm.db'],
  [/\bsessionStorage\b/, 'sessionStorage does not work in the sandbox — use React state or crm.db'],
  [/\bindexedDB\b/, 'indexedDB does not work in the sandbox — use crm.db'],
  [/\bdocument\.cookie\b/, 'cookies do not work in the sandbox'],
  [/\beval\s*\(/, 'eval() is not allowed'],
  [/\bnew\s+Function\s*\(/, 'new Function() is not allowed'],
  [/\bimportScripts\b/, 'importScripts is not allowed'],
  [/\bwindow\.(top|parent|opener)\b/, 'window.top / window.parent / window.opener are not allowed — use the crm bridge'],
  [/\bimport\s*\(\s*['"`]https?:/, 'importing code from a URL is not allowed'],
  [/<script\b/i, '<script> tags are not allowed'],
];
const IMPORT_RE = /(?:^|[\s;])(?:import\s[^'"`]*?from\s*|import\s*|export\s[^'"`]*?from\s*)['"`]([^'"`]+)['"`]/g;
const REQUIRE_RE = /\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

function listFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) out.push({ rel: path.relative(base, p), link: true });
    else if (e.isDirectory()) listFiles(p, base, out);
    else out.push({ rel: path.relative(base, p), size: fs.statSync(p).size });
  }
  return out;
}

export function validateSource(srcDir) {
  const problems = [];
  if (!fs.existsSync(srcDir)) return { problems: ['The src/ folder is missing.'], pages: [], files: [] };
  const files = listFiles(srcDir);
  const rels = files.map((f) => f.rel.split(path.sep).join('/'));

  if (files.some((f) => f.link)) problems.push('src/ must not contain symbolic links.');
  if (files.length > MAX_FILES) problems.push(`src/ has ${files.length} files (at most ${MAX_FILES}).`);
  const bytes = files.reduce((n, f) => n + (f.size || 0), 0);
  if (bytes > MAX_BYTES) problems.push(`src/ is ${(bytes / 1048576).toFixed(2)} MB (at most 1.5 MB).`);
  for (const r of rels) if (!ALLOWED_EXT.has(path.extname(r).toLowerCase())) problems.push(`src/${r}: only .jsx, .js, .json, .css, .svg and .md files are allowed.`);

  let pages = [];
  try {
    pages = JSON.parse(fs.readFileSync(path.join(srcDir, 'pages.json'), 'utf8'));
    if (!Array.isArray(pages)) throw new Error('not a list');
  } catch (e) {
    problems.push(`src/pages.json must be a JSON list of pages (${e.message}).`);
    pages = [];
  }
  if (Array.isArray(pages)) {
    if (!pages.length || pages.length > 10) problems.push('src/pages.json must list 1 to 10 pages.');
    const ids = new Set();
    for (const p of pages) {
      if (!p || typeof p !== 'object') { problems.push('Every entry of src/pages.json must be an object { id, title, icon }.'); continue; }
      if (!PAGE_ID.test(String(p.id || ''))) problems.push(`Page id "${p.id}" must use lower-case letters, digits and - (max 40).`);
      else if (ids.has(p.id)) problems.push(`Page id "${p.id}" is listed twice.`);
      else if (!rels.includes(`pages/${p.id}.jsx`)) problems.push(`Page "${p.id}" needs the file src/pages/${p.id}.jsx.`);
      ids.add(p.id);
      if (!String(p.title || '').trim() || String(p.title).length > 40) problems.push(`Page "${p.id}" needs a title of 1 to 40 characters.`);
      if (!ICONS.includes(p.icon)) problems.push(`Page "${p.id}": icon "${p.icon}" is not one of: ${ICONS.join(', ')}.`);
    }
  }

  for (const r of rels.filter((x) => /\.(jsx|js)$/.test(x))) {
    const text = fs.readFileSync(path.join(srcDir, r), 'utf8');
    for (const [re, what] of FORBIDDEN) if (re.test(text)) problems.push(`src/${r}: ${what}.`);
    for (const re of [IMPORT_RE, REQUIRE_RE]) {
      re.lastIndex = 0;
      for (let m; (m = re.exec(text));) {
        const spec = m[1];
        const ok = spec.startsWith('./') || spec.startsWith('../') || spec === '@crm' || spec === 'react' || spec === 'react-dom' || spec.startsWith('react/') || spec.startsWith('react-dom/');
        if (!ok) problems.push(`src/${r} imports "${spec}". Only react, react-dom, '@crm' and your own files in src/ can be imported.`);
        if ((spec.startsWith('../') || spec.startsWith('./')) && !path.resolve(path.dirname(path.join(srcDir, r)), spec).startsWith(path.resolve(srcDir))) {
          problems.push(`src/${r} imports "${spec}", which is outside src/.`);
        }
      }
    }
  }

  const validPages = Array.isArray(pages) ? pages.filter((p) => p && PAGE_ID.test(String(p.id || ''))).map((p) => ({ id: p.id, title: String(p.title || p.id).slice(0, 40), icon: ICONS.includes(p.icon) ? p.icon : 'Layers' })) : [];
  return { problems: [...new Set(problems)].slice(0, 40), pages: validPages, files: rels };
}
