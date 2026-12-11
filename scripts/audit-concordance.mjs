// Deterministic concordance pass over dict/en.json + dict/ru.json.
// Feeds the contextual naming audit: same-EN divergence, per-concept RU
// word landscape, untranslated Latin leftovers, "ты"-forms, period drift.
// Output: dict-work/concordance.md (workdir, not committed).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const en = JSON.parse(fs.readFileSync(path.join(root, 'dict', 'en.json'), 'utf8'));
const ru = JSON.parse(fs.readFileSync(path.join(root, 'dict', 'ru.json'), 'utf8'));
const keys = Object.keys(en);

const lines = [];
const out = (s = '') => lines.push(s);

// --- prefix counts
out('# Concordance: dict/en.json vs dict/ru.json');
out(`\nkeys: ${keys.length}`);
const prefixes = {};
for (const k of keys) { const p = k.split('.')[0]; prefixes[p] = (prefixes[p] ?? 0) + 1; }
out('\nprefix counts:');
for (const [p, n] of Object.entries(prefixes).sort((a, b) => b[1] - a[1])) out(`- ${p}: ${n}`);

// --- same EN, different RU
out('\n## Same EN value, multiple RU translations');
const byEn = new Map();
for (const k of keys) {
  const arr = byEn.get(en[k]) ?? [];
  arr.push(k);
  byEn.set(en[k], arr);
}
let divergent = 0;
const divergentExamples = [];
for (const [enText, ks] of byEn) {
  if (ks.length < 2) continue;
  const variants = new Map();
  for (const k of ks) {
    const arr = variants.get(ru[k]) ?? [];
    arr.push(k);
    variants.set(ru[k], arr);
  }
  if (variants.size > 1) {
    divergent += 1;
    if (divergentExamples.length < 60) {
      divergentExamples.push({ en: enText, variants: [...variants.entries()].map(([v, vks]) => ({ ru: v, keys: vks.slice(0, 3), n: vks.length })) });
    }
  }
}
out(`divergent EN groups: ${divergent}`);
for (const g of divergentExamples) {
  out(`\nEN: ${JSON.stringify(g.en)}`);
  for (const v of g.variants) out(`  - (${v.n}) ${JSON.stringify(v.ru)} e.g. ${v.keys.join(', ')}`);
}

// --- per-concept RU word landscape
const STOP = new Set('the a an and or of to in on for with without your you yours is are was were be been it its this that these those from by at as into over under per if when then than so such not no do does did can could will would should may might must have has had not only also just more most other some any all each every one two first'.split(' '));
const STOP_RU = new Set('в на с по для от до из у о об к и или а но не ни что это как так же уже ещё еще при без над под про через после перед между если когда тогда то его её их наш ваш вы он она они мы ты себя себе ему ей им нас вас них здесь там где куда откуда который которая которые которого которой быть есть был была было будут может можно нужно должен должна должны этот эта эти тот та те весь вся все каждый другой какой такой'.split(' '));
const WORD_RE = /[\p{L}][\p{L}\-']+/gu;
const tally = (text, stop) => {
  const m = new Map();
  for (const w of text.toLowerCase().matchAll(WORD_RE)) {
    const word = w[0];
    if (word.length < 3 || stop.has(word)) continue;
    m.set(word, (m.get(word) ?? 0) + 1);
  }
  return m;
};

const CONCEPTS = [
  'session', 'workspace', 'worktree', 'branch', 'commit', 'push', 'pull', 'agent', 'subagent', 'workflow',
  'provider', 'model', 'prompt', 'terminal', 'settings', 'tab', 'sidebar', 'panel', 'dialog', 'toast',
  'extension', 'plugin', 'skill', 'tray', 'onboarding', 'walkthrough', 'lead', 'machine', 'host', 'instance',
  'account', 'permission', 'approval', 'secret', 'token', 'quota', 'schedule', 'snippet', 'stack', 'diff',
  'review', 'checkpoint', 'snapshot', 'artifact', 'runtime', 'sandbox', 'queue', 'draft', 'fork', 'clone',
  'merge', 'revert', 'rollback', 'turn', 'message', 'folder', 'directory', 'file', 'dashboard', 'board',
  'usage', 'cost', 'limit', 'retry', 'resume', 'cancel', 'delete', 'remove', 'archive', 'restore',
];
out('\n## Concept landscape (EN term -> frequent RU words in matching keys)');
for (const concept of CONCEPTS) {
  const re = new RegExp(`\\b${concept}\\b`, 'i');
  const matched = keys.filter((k) => re.test(en[k]));
  if (!matched.length) continue;
  const counts = new Map();
  for (const k of matched) for (const [w, n] of tally(ru[k], STOP_RU)) counts.set(w, (counts.get(w) ?? 0) + n);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w, n]) => `${w}:${n}`).join(', ');
  out(`- ${concept} (${matched.length} keys): ${top}`);
}

// --- Latin leftovers in RU
const BRAND = new Set(['openchamber', 'opencode', 'github', 'gitlab', 'api', 'cli', 'mcp', 'url', 'json', 'http', 'https', 'ssh', 'utc', 'id', 'oauth', 'html', 'css', 'js', 'ts', 'ansi', 'csv', 'pdf', 'png', 'svg', 'cpu', 'ram', 'gpu', 'ai', 'ui', 'sdk', 'ipc', 'ws', 'wss', 'dns', 'tls', 'ssl']);
out('\n## Latin tokens inside RU strings (brand whitelist excluded)');
const latin = new Map();
const latinKeys = new Map();
for (const k of keys) {
  const cleaned = ru[k].replace(/\{[^{}]*\}/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  for (const m of cleaned.matchAll(/[A-Za-z][A-Za-z0-9\-]{1,}/g)) {
    const w = m[0].toLowerCase();
    if (BRAND.has(w)) continue;
    latin.set(w, (latin.get(w) ?? 0) + 1);
    const arr = latinKeys.get(w) ?? [];
    if (arr.length < 3) arr.push(k);
    latinKeys.set(w, arr);
  }
}
for (const [w, n] of [...latin.entries()].sort((a, b) => b[1] - a[1]).slice(0, 80)) {
  out(`- ${w}: ${n} e.g. ${latinKeys.get(w).join(', ')}`);
}

// --- "ты"-forms
out('\n## Second-person singular forms in RU (glossary bans "ты")');
const tyRe = /\b(ты|тебе|тебя|твой|твоя|твоё|твои|твоих|твоему|твоей|твоём|твою)\b/i;
const tyKeys = keys.filter((k) => tyRe.test(ru[k]));
out(`keys: ${tyKeys.length}`);
for (const k of tyKeys.slice(0, 40)) out(`- ${k}: EN=${JSON.stringify(en[k])} RU=${JSON.stringify(ru[k])}`);

// --- terminal punctuation drift
out('\n## Terminal punctuation drift (EN no period, RU has one, and vice versa)');
let added = 0; const addedEx = [];
let dropped = 0; const droppedEx = [];
for (const k of keys) {
  const enEnd = /[.!?…:]$/.test(en[k].trim());
  const ruEnd = /[.!?…:]$/.test(ru[k].trim());
  if (!enEnd && ruEnd && /[.]$/.test(ru[k].trim())) { added++; if (addedEx.length < 25) addedEx.push(k); }
  if (enEnd && !ruEnd) { dropped++; if (droppedEx.length < 25) droppedEx.push(k); }
}
out(`RU adds final period: ${added}; RU drops EN terminal mark: ${dropped}`);
for (const k of addedEx) out(`- ADDED ${k}: EN=${JSON.stringify(en[k])} RU=${JSON.stringify(ru[k])}`);
for (const k of droppedEx) out(`- DROPPED ${k}: EN=${JSON.stringify(en[k])} RU=${JSON.stringify(ru[k])}`);

const dest = path.join(root, 'dict-work', 'concordance.md');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, `${lines.join('\n')}\n`, 'utf8');
console.log(`wrote ${dest} (${lines.length} lines)`);
