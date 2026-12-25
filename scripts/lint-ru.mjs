// Deterministic heuristics for dict/ru.json. The contextual pass is the
// ru-i18n-reviewer agent's job; this script catches what a machine can prove.
//
// Usage:
//   bun scripts/lint-ru.mjs                        # whole dictionary
//   bun scripts/lint-ru.mjs --prefix settings.voice
//   bun scripts/lint-ru.mjs --keys dict-work/todo.txt   # one key per line
//   bun scripts/lint-ru.mjs --old <old-en.json>    # only keys new or changed against an older en snapshot
//   bun scripts/lint-ru.mjs --json                 # machine-readable output
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};
const has = (name) => argv.includes(name);

const en = JSON.parse(fs.readFileSync(path.join(root, 'dict', 'en.json'), 'utf8'));
const ru = JSON.parse(fs.readFileSync(path.join(root, 'dict', 'ru.json'), 'utf8'));
const oldEn = arg('--old') ? JSON.parse(fs.readFileSync(arg('--old'), 'utf8')) : null;
const keysFile = arg('--keys');
const prefix = arg('--prefix');
const jsonOut = has('--json');

let keys = Object.keys(en);
if (keysFile) {
  const wanted = new Set(fs.readFileSync(keysFile, 'utf8').split(/\r?\n/).map((l) => l.split('\t')[0].trim()).filter(Boolean));
  keys = keys.filter((k) => wanted.has(k));
}
if (prefix) keys = keys.filter((k) => k.startsWith(prefix));
if (oldEn) keys = keys.filter((k) => !(k in oldEn) || oldEn[k] !== en[k]);

const placeholders = (text) => {
  const found = [];
  const rest = String(text).replace(/\{([A-Za-z0-9_]+),\s*plural,((?:[^{}]|\{[^{}]*\})*)\}/g, (_m, name) => {
    found.push(name);
    return '';
  });
  for (const m of rest.matchAll(/\{([^{}]+)\}/g)) found.push(m[1]);
  return found.sort().join(',');
};

// Terms the corpus settled on (see dict-work/GLOSSARY.md). Each rule fires
// when the English source mentions the concept and the Russian value uses a
// competing word instead of the chosen one.
const GLOSSARY = [
  { en: /\bworktree/i, prefer: /ворктри/i, name: 'worktree → ворктри', bad: /рабочее дерево|ворк-?дерево/i },
  { en: /\bsubagents?\b/i, prefer: /подагент/i, name: 'subagent → подагент', bad: /субагент/i },
  { en: /\battachments?\b/i, prefer: /вложени/i, name: 'attachment → вложение', bad: /аттач/i },
  { en: /\bsessions?\b/i, prefer: /сесси/i, name: 'session → сессия', bad: /сеанс/i },
  { en: /\b(?:machines?|computers?)\b/i, prefer: /машин|компьютер/i, name: 'machine → машина/компьютер', bad: null },
  { en: /\bproviders?\b/i, prefer: /провайдер/i, name: 'provider → провайдер', bad: /поставщик/i },
  { en: /\bworkflows?\b/i, prefer: /воркфлоу/i, name: 'workflow → воркфлоу', bad: /рабочий процесс/i },
  { en: /\bsnippets?\b/i, prefer: /сниппет/i, name: 'snippet → сниппет', bad: null },
  { en: /\bplugin\b/i, prefer: /плагин/i, name: 'plugin → плагин', bad: null },
  { en: /\bextensions?\b/i, prefer: /расширени/i, name: 'extension → расширение', bad: /экстеншн|плагин/i },
];

const LATIN_OK = new Set([
  'id', 'api', 'url', 'uri', 'json', 'http', 'https', 'png', 'pdf', 'mcp', 'tts', 'stt', 'ai', 'ui', 'ux', 'git', 'ssh', 'cli', 'sdk',
  'opencode', 'openchamber', 'github', 'linear', 'gitlab', 'slack', 'discord', 'telegram', 'claude', 'gemini', 'openai', 'anthropic',
  'deepseek', 'kimi', 'qwen', 'qwen3', 'kokoro', 'holostts', 'supertonic', 'elevenlabs', 'whisper', 'parakeet', 'wasm', 'sql', 'yaml',
  'toml', 'css', 'html', 'js', 'ts', 'tsx', 'jsx', 'docker', 'linux', 'windows', 'macos', 'mac', 'vscode', 'pwa', 'jwt', 'oauth',
  'base64', 'utf', 'sha', 'pin', 'csv', 'zip', 'tar', 'exe', 'app', 'web', 'ip', 'dns', 'tls', 'ssl', 'wan', 'lan', 'gpu', 'cpu',
  'ram', 'ssd', 'hdd', 'usb', 'cd', 'ci', 'pr', 'mr', 'ok', 'ide', 'lsp', 'npm', 'bun', 'node', 'deno', 'python', 'ruby', 'go',
  'rust', 'java', 'dotnet', 'powershell', 'bash', 'zsh', 'fish', 'shell', 'terminal', 'agent', 'lead', 'worktree', 'chat', 'plan',
  'goal', 'zen', 'workflow', 'workflows', 'squad', 'squads', 'prompt', 'prompts', 'token', 'tokens', 'cache', 'stash', 'apply', 'drop',
  'pop', 'head', 'gh', 'auth', 'login', 'run', 'start', 'stop', 'create', 'delete', 'rename', 'open', 'close', 'search', 'reload',
]);

const findings = [];
const add = (severity, key, rule, detail) => findings.push({ severity, key, rule, detail, en: en[key], ru: ru[key] });

const isLabelKey = (k) => /\.(label|title|short|placeholder|aria|name|badge|tab|button|header|hint)$/i.test(k) && !/\.(info|description|hint)/i.test(k);

for (const key of keys) {
  const src = en[key];
  const dst = ru[key];
  if (typeof dst !== 'string') {
    add('error', key, 'missing', 'нет перевода');
    continue;
  }
  if (!dst.trim() && src.trim()) {
    add('error', key, 'empty', 'пустой перевод');
    continue;
  }
  if (placeholders(src) !== placeholders(dst)) {
    add('error', key, 'placeholder', `плейсхолдеры расходятся: en=[${placeholders(src)}] ru=[${placeholders(dst)}]`);
  }
  if (dst === src && /[A-Za-z]{2}.*[A-Za-z]{2}/.test(src) && /[a-z]/.test(src)) {
    add('warning', key, 'untranslated', 'совпадает с английским');
  }
  const wsEn = /^\s|\s$/.test(src) ? src.match(/^\s*|\s*$/g).join('') : '';
  const wsRu = /^\s|\s$/.test(dst) ? dst.match(/^\s*|\s*$/g).join('') : '';
  if (wsEn !== wsRu) add('info', key, 'edge-space', 'пробелы по краям отличаются от английского');
  if (/\s{2,}/.test(dst.replace(/\n/g, ' '))) add('warning', key, 'double-space', 'двойной пробел');

  const latin = dst.replace(/\{[^}]*\}/g, ' ').match(/[A-Za-z][A-Za-z0-9_.+-]{2,}/g) ?? [];
  const stray = latin.filter((w) => !LATIN_OK.has(w.toLowerCase().replace(/[.+_-]+$/g, '')));
  if (stray.length && !/^[\s\p{P}\p{S}]*$/.test(src)) add('info', key, 'latin', `латиница в переводе: ${stray.join(', ')}`);

  const ratio = dst.length / Math.max(1, src.length);
  if (ratio > 1.7 && dst.length > 36) add('info', key, 'length', `перевод длиннее оригинала в ${ratio.toFixed(1)}×`);
  if (isLabelKey(key) && dst.length > 48) add('info', key, 'label-length', `подпись ${dst.length} символов (ориентир 48)`);

  if (/\.\.\./.test(dst) && !/\.\.\./.test(src)) add('info', key, 'ellipsis', 'три точки вместо …');

  if (/(^|[\s(«"'])(ты|тебе|тебя|твой|твоя|твоё|твои)(?=[\s,.;:!?)»"']|$)/i.test(dst)) add('warning', key, 'ty-form', 'обращение на «ты»; в словаре — «вы»');

  for (const g of GLOSSARY) {
    if (g.en.test(src) && g.bad && g.bad.test(dst) && !g.prefer.test(dst)) {
      add('warning', key, 'glossary', `${g.name}: в переводе «${dst}»`);
    }
  }

  const lead = (s) => s.trim().match(/^[A-Za-zА-Яа-яЁё]/)?.[0] ?? '';
  const upEn = /^[A-ZА-ЯA-Z]/.test(src.trim());
  const upRu = /^[A-ZА-ЯЁ]/.test(dst.trim());
  if (upEn && !upRu && !/^[a-z]/.test(dst.trim())) add('info', key, 'case', 'заглавная буква потеряна');
  if (/\.$/.test(src.trim()) && /[^.\s…!?:»)]$/.test(dst.trim()) && !/\}$/.test(dst.trim())) add('info', key, 'period', 'точка в конце потеряна');
  const open = (dst.match(/[({[]/g) ?? []).length;
  const close = (dst.match(/[)}\]]/g) ?? []).length;
  if (open !== close) add('error', key, 'brackets', 'непарные скобки');

  if (lead(src) && src.startsWith(' ') && !dst.startsWith(' ')) add('info', key, 'edge-space', 'в английском исходнике ведущий пробел');
}

// Same English value translated differently under one prefix — context may
// justify it, so this is information for the reviewer, not an error.
const byValue = new Map();
for (const key of keys) {
  if (typeof ru[key] !== 'string') continue;
  const val = `${en[key]}\u0000${ru[key]}`;
  if (!byValue.has(en[key])) byValue.set(en[key], new Map());
  const bucket = byValue.get(en[key]);
  if (!bucket.has(ru[key])) bucket.set(ru[key], []);
  bucket.get(ru[key]).push(key);
}
for (const [eng, bucket] of byValue) {
  if (bucket.size < 2 || !/[A-Za-z]{3}/.test(eng)) continue;
  const variants = [...bucket.entries()].map(([r, ks]) => `${r} ← ${ks.slice(0, 3).join(', ')}${ks.length > 3 ? ` (+${ks.length - 3})` : ''}`);
  findings.push({ severity: 'info', key: '*', rule: 'variant', detail: `«${eng}» переведено по-разному: ${variants.join(' | ')}` });
}

const order = { error: 0, warning: 1, info: 2 };
findings.sort((a, b) => order[a.severity] - order[b.severity]);

if (jsonOut) {
  console.log(JSON.stringify({ scanned: keys.length, findings }, null, 2));
} else {
  const count = (s) => findings.filter((f) => f.severity === s).length;
  console.log(`lint-ru: ${keys.length} ключей, error ${count('error')}, warning ${count('warning')}, info ${count('info')}`);
  for (const f of findings) {
    if (f.severity === 'info' && !has('--all')) continue;
    console.log(`${f.severity.toUpperCase()} ${f.key} [${f.rule}] ${f.detail}`);
    if (f.severity === 'error') console.log(`  en: ${JSON.stringify(f.en)}\n  ru: ${JSON.stringify(f.ru)}`);
  }
  if (!has('--all') && count('info') > 0) console.log(`… ${count('info')} info скрыто, покажите с --all`);
}
if (findings.some((f) => f.severity === 'error')) process.exitCode = 1;
