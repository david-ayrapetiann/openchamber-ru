// End-to-end test of the service against COPIES of the real installed
// chunks (the installed app is never touched). Verifies:
//   auto-apply on start, RU + EN fallback values, eggs replacement,
//   /restore returns byte-identical originals, SIGTERM restores too.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceAssets = path.join(
  process.env.LOCALAPPDATA ?? '',
  'Programs', '@openchamberelectron', 'resources', 'web-dist', 'assets',
);
if (!fs.existsSync(sourceAssets)) {
  console.log('SKIP: installed OpenChamber assets not found at', sourceAssets);
  process.exit(0);
}
const mainName = fs.readdirSync(sourceAssets).find((n) => /^uk-[\w-]+\.js$/.test(n)
  && fs.statSync(path.join(sourceAssets, n)).size > 200_000);
const eggsName = fs.readdirSync(sourceAssets).find((n) => /^uk-[\w-]+\.js$/.test(n)
  && fs.statSync(path.join(sourceAssets, n)).size < 50_000
  && fs.readFileSync(path.join(sourceAssets, n), 'utf8').includes('draftTitle'));
if (!mainName) { console.error('main uk chunk not found'); process.exit(2); }

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ru-test-'));
const assets = path.join(work, 'web-dist', 'assets');
fs.mkdirSync(assets, { recursive: true });
fs.writeFileSync(path.join(work, 'web-dist', 'index.html'), '<html></html>');
// On a machine where RU is already applied the installed chunk is the
// patched output; prefer the service backup (true Ukrainian original) so
// the test exercises apply on a genuine original either way.
const backupDirForTest = path.join(
  process.env.USERPROFILE ?? '', '.config', 'openchamber', 'guest-data', 'openchamber-ru', 'backup',
);
const origBackup = fs.existsSync(backupDirForTest)
  ? fs.readdirSync(backupDirForTest).find((n) => n.startsWith(`${mainName}.`) && n.endsWith('.orig'))
  : null;
if (origBackup) {
  fs.copyFileSync(path.join(backupDirForTest, origBackup), path.join(assets, mainName));
  console.log('using original from service backup:', origBackup);
} else {
  fs.copyFileSync(path.join(sourceAssets, mainName), path.join(assets, mainName));
}
if (eggsName) {
  const eggsBackup = fs.existsSync(backupDirForTest)
    ? fs.readdirSync(backupDirForTest).find((n) => n.startsWith(`${eggsName}.`) && n.endsWith('.orig'))
    : null;
  if (eggsBackup) fs.copyFileSync(path.join(backupDirForTest, eggsBackup), path.join(assets, eggsName));
  else fs.copyFileSync(path.join(sourceAssets, eggsName), path.join(assets, eggsName));
}
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const intlName = fs.readdirSync(sourceAssets).filter((n) => n.endsWith('.js')).find((n) => {
  try { return /uk\s*:\s*["'](uk-UA|ru-RU)["']/.test(fs.readFileSync(path.join(sourceAssets, n), 'utf8')); } catch { return false; }
});
if (intlName) {
  const intlBackup = fs.existsSync(backupDirForTest)
    ? fs.readdirSync(backupDirForTest).find((n) => n.startsWith(`${intlName}.`) && n.endsWith('.orig'))
    : null;
  if (intlBackup) fs.copyFileSync(path.join(backupDirForTest, intlBackup), path.join(assets, intlName));
  else fs.copyFileSync(path.join(sourceAssets, intlName), path.join(assets, intlName));
}
const intlHash0 = intlName ? hash(path.join(assets, intlName)) : null;
const asarSource = path.join(sourceAssets, '..', '..', 'app.asar');
const asarCopy = path.join(work, 'app.asar');
const hasAsar = fs.existsSync(asarSource);
if (hasAsar) fs.copyFileSync(asarSource, asarCopy);
const asarHash0 = hasAsar ? hash(asarCopy) : null;
const mainHash0 = hash(path.join(assets, mainName));
const eggsHash0 = eggsName ? hash(path.join(assets, eggsName)) : null;
console.log('work', work, 'main', mainName, 'eggs', eggsName);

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
  for (let i = 0; i < 50; i += 1) {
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
await new Promise((r) => setTimeout(r, 800)); // auto-apply runs right after listen
const status1 = await call('/status');
assert(status1.patched === true, `auto-applied on start (coverage=${JSON.stringify(status1.coverage)})`);

const section1 = await call('/status-section');
assert(section1.rows?.length === 2 && section1.rows[0].value === 'Русский включён', 'status-section shows patched state');
const sectionRestore = await call('/status-section', 'POST', { id: 'restore' });
assert(sectionRestore.rows?.[0]?.value === 'Украинский (оригинал)', 'status-section action restores');
const sectionApply = await call('/status-section', 'POST', { id: 'apply' });
assert(sectionApply.rows?.[0]?.value === 'Русский включён', 'status-section action applies');

const patchedMod = await import(`${pathToFileURL(path.join(assets, mainName)).href}?v=1`);
assert(/^Загрузка[.…]{1,3}$/.test(patchedMod.dict['common.loading'] ?? ''), 'ru value in place');
assert(typeof patchedMod.dict['mobile.connect.account.noMachines'] === 'string'
  && patchedMod.dict['mobile.connect.account.noMachines'].length > 0, 'untranslated key has fallback text');
assert(Object.keys(patchedMod.dict).length === 11843, `key count intact (${Object.keys(patchedMod.dict).length})`);

if (eggsName) {
  const eggsMod = await import(`${pathToFileURL(path.join(assets, eggsName)).href}?v=1`);
  assert(eggsMod.copy.thinking[0] === 'думает', 'eggs replaced with Russian');
  assert(hash(path.join(assets, eggsName)) !== eggsHash0, 'eggs file changed');
}

if (intlName) {
  const intlContent = fs.readFileSync(path.join(assets, intlName), 'utf8');
  assert(!/uk\s*:\s*["']uk-UA["']/.test(intlContent) && /uk\s*:\s*["']ru-RU["']/.test(intlContent), 'intl map uk-UA -> ru-RU');
}

if (hasAsar) {
  const asarBuf = fs.readFileSync(asarCopy);
  assert(asarBuf.length === fs.statSync(asarSource).size, 'asar size unchanged (same-length patch)');
  const esc = (s) => Buffer.from([...s].map((ch) => {
    const cp = ch.codePointAt(0);
    return cp >= 128 ? `\\u${cp.toString(16).padStart(4, '0')}` : ch;
  }).join(''), 'ascii');
  assert(asarBuf.includes(esc('Копировать ссылку')), 'asar menu label replaced with Russian (escaped form)');
  assert(!asarBuf.includes(esc('Копіювати посилання')), 'asar Ukrainian label gone');
}

const restored = await call('/restore', 'POST', {});
assert(restored.ok === true, '/restore ok');
assert(hash(path.join(assets, mainName)) === mainHash0, 'main chunk byte-identical after restore');
if (eggsName) assert(hash(path.join(assets, eggsName)) === eggsHash0, 'eggs chunk byte-identical after restore');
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

console.log('ALL OK');
cleanup(true);
