// End-to-end test of the service against COPIES of the real installed
// chunks (the installed app is never touched). Verifies the English-slot
// model: auto-apply on start patches the en-dict holder chunk, the eggs
// object in the entry chunk and the Intl en entry; the uk chunk and
// app.asar are untouched; /restore returns byte-identical originals;
// SIGTERM/watchdog restores too.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceAssets = path.join(
  process.env.LOCALAPPDATA ?? '',
  'Programs', '@openchamberelectron', 'resources', 'web-dist', 'assets',
);
if (!fs.existsSync(sourceAssets)) {
  console.log('SKIP: installed OpenChamber assets not found at', sourceAssets);
  process.exit(0);
}

const enDict = JSON.parse(fs.readFileSync(path.join(root, 'dict', 'en.json'), 'utf8'));
const ruDict = JSON.parse(fs.readFileSync(path.join(root, 'dict', 'ru.json'), 'utf8'));
const eggsRu = JSON.parse(fs.readFileSync(path.join(root, 'dict', 'eggs-ru.json'), 'utf8'));
const pair = (k, v) => `${JSON.stringify(k)}:${JSON.stringify(v)}`;

const jsFiles = () => fs.readdirSync(sourceAssets).filter((n) => n.endsWith('.js'));
const mainProbe = pair('mobile.connect.account.noMachines', enDict['mobile.connect.account.noMachines']);
const mainRuPair = pair('mobile.connect.account.noMachines', ruDict['mobile.connect.account.noMachines']);
const findFile = (probe) => jsFiles().find((n) => {
  try { return fs.readFileSync(path.join(sourceAssets, n), 'utf8').includes(probe); } catch { return false; }
});
// Probes in both languages: on an already-patched install the holder
// and entry chunks no longer contain the English strings (the patcher
// locates them the same way). Originals come from service backups below.
const mainName = findFile(mainProbe) ?? findFile(mainRuPair);
// English eggs live in the large entry chunk; small per-locale eggs
// chunks share the shape but hold other languages — require a large
// file with the English or already-patched Russian eggs object.
const eggsName = jsFiles().find((n) => {
  try {
    const p = path.join(sourceAssets, n);
    if (fs.statSync(p).size <= 1_000_000) return false;
    const content = fs.readFileSync(p, 'utf8');
    return (content.includes('draftTitle:{everyday:[')
      && content.includes('What are we working on in {project}?'))
      || content.includes('"draftTitle":{"everyday":[');
  } catch { return false; }
});
const intlName = jsFiles().find((n) => {
  try { return /en\s*:\s*["'](en-US|ru-RU)["']/.test(fs.readFileSync(path.join(sourceAssets, n), 'utf8')); } catch { return false; }
});
if (!mainName) { console.error('en dict holder chunk not found (probe pair mismatch)'); process.exit(2); }
if (!eggsName) { console.error('eggs entry chunk not found'); process.exit(2); }
console.log('main(en holder)', mainName, 'eggs(entry)', eggsName, 'intl', intlName);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ru-test-'));
const assets = path.join(work, 'web-dist', 'assets');
fs.mkdirSync(assets, { recursive: true });
fs.writeFileSync(path.join(work, 'web-dist', 'index.html'), '<html></html>');

// On a machine where RU is already applied the installed chunks are the
// patched output; prefer the service backups (true originals) so the
// test exercises apply on genuine originals either way.
const backupDirForTest = path.join(
  process.env.USERPROFILE ?? '', '.config', 'openchamber', 'guest-data', 'openchamber-ru', 'backup',
);
function copyOriginal(name) {
  const backup = fs.existsSync(backupDirForTest)
    ? fs.readdirSync(backupDirForTest).filter((n) => n.startsWith(`${name}.`) && n.endsWith('.orig'))
      .map((n) => path.join(backupDirForTest, n))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
    : null;
  const src = backup ?? path.join(sourceAssets, name);
  fs.copyFileSync(src, path.join(assets, name));
  if (backup) console.log('using original from service backup:', path.basename(src));
}
copyOriginal(mainName);
copyOriginal(eggsName);
if (intlName) {
 copyOriginal(intlName);
  // Prefer a truly pristine intl backup (en-US + uk-UA): a legacy
  // uk-era backup may be newer by mtime but holds patched content.
  const intlBackups = fs.existsSync(backupDirForTest)
    ? fs.readdirSync(backupDirForTest).filter((n) => n.startsWith(`${intlName}.`) && n.endsWith('.orig'))
    : [];
  const pristine = intlBackups.find((n) => {
    const c = fs.readFileSync(path.join(backupDirForTest, n), 'utf8');
    return /en\s*:\s*["']en-US["']/.test(c) && /uk\s*:\s*["']uk-UA["']/.test(c);
  });
  if (pristine) {
    fs.copyFileSync(path.join(backupDirForTest, pristine), path.join(assets, intlName));
    console.log('using pristine intl backup:', pristine);
  }
}

// A uk chunk copy proves the Ukrainian slot is never touched.
const ukName = jsFiles().find((n) => /^uk-[\w-]+\.js$/.test(n)
  && fs.statSync(path.join(sourceAssets, n)).size > 200_000);
if (ukName) copyOriginal(ukName);

const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const mainHash0 = hash(path.join(assets, mainName));
const eggsHash0 = hash(path.join(assets, eggsName));
const intlHash0 = intlName ? hash(path.join(assets, intlName)) : null;
const ukHash0 = ukName ? hash(path.join(assets, ukName)) : null;
const asarSource = path.join(sourceAssets, '..', '..', 'app.asar');
const asarCopy = path.join(work, 'app.asar');
const hasAsar = fs.existsSync(asarSource);
if (hasAsar) fs.copyFileSync(asarSource, asarCopy);
const asarHash0 = hasAsar ? hash(asarCopy) : null;
console.log('work', work);

const port = 45991;
const token = 'test-token';
const child = spawn(process.execPath, [path.join(root, 'service', 'main.js')], {
  env: {
    ...process.env,
    OPENCHAMBER_SERVICE_PORT: String(port),
    OPENCHAMBER_SERVICE_TOKEN: token,
    OPENCHAMBER_SERVICE_DATA_DIR: path.join(work, 'data'),
    OPENCHAMBER_RU_ASSETS: assets,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => process.stdout.write(`[svc] ${d}`));
child.stderr.on('data', (d) => process.stderr.write(`[svc!] ${d}`));

const call = async (pathname, method = 'GET', body) => {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
};
const waitHealth = async () => {
  for (let i = 0; i < 80; i += 1) {
    try { const r = await call('/health'); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('service did not become healthy');
};

const assert = (cond, message) => {
  if (!cond) { console.error('FAIL:', message); cleanup(false); process.exit(1); }
  console.log('ok:', message);
};
function cleanup(ok) {
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
  if (ok) fs.rmSync(work, { recursive: true, force: true });
}

await waitHealth();
await new Promise((r) => setTimeout(r, 1200)); // auto-apply runs right after listen
const status1 = await call('/status');
assert(status1.patched === true, `auto-applied on start (coverage=${JSON.stringify(status1.coverage)})`);
assert(status1.coverage?.ruKeys === Object.keys(ruDict).length, `all ru keys patched (${status1.coverage?.ruKeys})`);
assert(status1.targetLocale === 'en', 'target locale is en');

const section1 = await call('/status-section');
assert(section1.rows?.length === 2 && section1.rows[0].value === 'Русский включён (слот English)', 'status-section shows patched state');
const sectionRestore = await call('/status-section', 'POST', { id: 'restore' });
assert(sectionRestore.rows?.[0]?.value === 'Английский (оригинал)', 'status-section action restores');
const sectionApply = await call('/status-section', 'POST', { id: 'apply' });
assert(sectionApply.rows?.[0]?.value === 'Русский включён (слот English)', 'status-section action applies');

const holderText = fs.readFileSync(path.join(assets, mainName), 'utf8');
fs.copyFileSync(path.join(assets, mainName), path.join(work, 'patched-main.js'));
assert(holderText.includes(pair('common.loading', ruDict['common.loading'])), 'ru value in place');
assert(holderText.includes(mainRuPair), 'ru noMachines value in place');
assert(!holderText.includes(mainProbe), 'en noMachines pair replaced');
const missingKeys = Object.keys(enDict).filter((k) => !holderText.includes(`${JSON.stringify(k)}:`));
assert(missingKeys.length === 0, `all ${Object.keys(enDict).length} keys still present (missing=${missingKeys.length})`);

const eggsText = fs.readFileSync(path.join(assets, eggsName), 'utf8');
assert(eggsText.includes(JSON.stringify(eggsRu.thinking[0])), 'eggs replaced with Russian');
assert(eggsText.includes('"draftTitle":{"everyday":['), 'eggs object replaced wholesale');
assert(!eggsText.includes('draftTitle:{everyday:['), 'english eggs object gone');

if (intlName) {
  const intlContent = fs.readFileSync(path.join(assets, intlName), 'utf8');
  assert(/en\s*:\s*["']ru-RU["']/.test(intlContent) && !/en\s*:\s*["']en-US["']/.test(intlContent), 'intl map en-US -> ru-RU');
  assert(/uk\s*:\s*["']uk-UA["']/.test(intlContent), 'intl uk entry left at uk-UA');
}

if (ukName) assert(hash(path.join(assets, ukName)) === ukHash0, 'uk chunk untouched');
if (hasAsar) assert(hash(asarCopy) === asarHash0, 'asar untouched in en mode');

const restored = await call('/restore', 'POST', {});
assert(restored.ok === true, '/restore ok');
assert(hash(path.join(assets, mainName)) === mainHash0, 'main chunk byte-identical after restore');
assert(hash(path.join(assets, eggsName)) === eggsHash0, 'eggs chunk byte-identical after restore');
if (intlName) assert(hash(path.join(assets, intlName)) === intlHash0, 'intl chunk byte-identical after restore');
if (hasAsar) assert(hash(asarCopy) === asarHash0, 'asar byte-identical after restore');

await call('/apply', 'POST', {});
assert(hash(path.join(assets, mainName)) !== mainHash0, '/apply re-patches');

const exited = new Promise((resolve) => child.once('exit', resolve));
child.kill('SIGTERM');
await exited;
// On Windows the kill never delivers SIGTERM to the service; the detached
// watchdog notices the dead pid within ~1.5s and restores instead.
let restoredByWatchdog = false;
for (let i = 0; i < 40; i += 1) {
  await new Promise((r) => setTimeout(r, 250));
  if (hash(path.join(assets, mainName)) === mainHash0) { restoredByWatchdog = true; break; }
}
assert(restoredByWatchdog, 'SIGTERM/watchdog restores original');

// Guard: a poisoned backup (patched bytes recorded as the "original",
// e.g. after state loss in the uk era) must not be restored blindly —
// restore falls back to a pristine backup of the same file.
const work2 = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ru-test2-'));
const assets2 = path.join(work2, 'web-dist', 'assets');
fs.mkdirSync(assets2, { recursive: true });
fs.writeFileSync(path.join(work2, 'web-dist', 'index.html'), '<html></html>');
fs.copyFileSync(path.join(work, 'patched-main.js'), path.join(assets2, mainName));
const data2 = path.join(work2, 'data');
fs.mkdirSync(path.join(data2, 'backup'), { recursive: true });
const patchedHashMain = hash(path.join(assets2, mainName));
const poisonedName = `${mainName}.${patchedHashMain.slice(0, 16)}.orig`;
fs.copyFileSync(path.join(work, 'patched-main.js'), path.join(data2, 'backup', poisonedName));
fs.copyFileSync(path.join(assets, mainName), path.join(data2, 'backup', `${mainName}.${mainHash0.slice(0, 16)}.orig`));
fs.writeFileSync(path.join(data2, 'state.json'), JSON.stringify({
  main: { file: mainName, backupName: poisonedName, originalHash: patchedHashMain, patchedHash: patchedHashMain },
}));
const port2 = 45992;
const child2 = spawn(process.execPath, [path.join(root, 'service', 'main.js')], {
  env: {
    ...process.env,
    OPENCHAMBER_SERVICE_PORT: String(port2),
    OPENCHAMBER_SERVICE_TOKEN: token,
    OPENCHAMBER_SERVICE_DATA_DIR: data2,
    OPENCHAMBER_RU_ASSETS: assets2,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child2.stdout.on('data', (d) => process.stdout.write(`[svc2] ${d}`));
child2.stderr.on('data', (d) => process.stderr.write(`[svc2!] ${d}`));
const call2 = async (pathname, method = 'GET') => {
  const res = await fetch(`http://127.0.0.1:${port2}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.json();
};
let healthy2 = false;
for (let i = 0; i < 80 && !healthy2; i += 1) {
  try { healthy2 = (await call2('/health')).ok === true; } catch { await new Promise((r) => setTimeout(r, 200)); }
}
assert(healthy2, 'guard-test service healthy');
await new Promise((r) => setTimeout(r, 800)); // auto-apply: already patched per state, no rewrite
const guardRestored = await call2('/restore', 'POST');
assert(guardRestored.ok === true, 'guard-test /restore ok');
assert(hash(path.join(assets2, mainName)) === mainHash0, 'poisoned backup not restored; pristine backup used');
child2.kill('SIGKILL');
await new Promise((r) => setTimeout(r, 1800)); // let watchdog2 exit before removing its cwd
fs.rmSync(work2, { recursive: true, force: true });

console.log('ALL OK');
cleanup(true);
