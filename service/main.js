// OpenChamber RU — companion service (host contract: bearer token,
// GET /health readiness, loopback only).
//
// keepRunning means the host starts this process with OpenChamber and
// brings it back when it stops. On start we auto-apply the patch; on
// SIGTERM (POSIX) we restore inline, and on Windows — where the host's
// kill never delivers SIGTERM to us — a detached watchdog restores
// instead. See patcher.mjs / watchdog.mjs / README.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPatcher } from './patcher.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.join(here, '..');
const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR
  || path.join(os.tmpdir(), 'openchamber-ru');
fs.mkdirSync(path.join(dataDir, 'backup'), { recursive: true });

const patcher = createPatcher({ pkgRoot, dataDir, execPath: process.execPath });

function spawnWatchdog() {
  try {
    const env = {
      ...process.env,
      OC_RU_WATCH_PID: String(process.pid),
      OC_RU_PKGROOT: pkgRoot,
      OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
    };
    // Electron-as-node needs the flag to behave as node; a real node/bun
    // binary must NOT receive it.
    if (!/^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath))) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    const child = spawn(process.execPath, [path.join(here, 'watchdog.mjs')], {
      // cwd must NOT be the package root: the host starts this service
      // with cwd=packageRoot, and a child inheriting it keeps the root
      // directory busy on Windows — the host's update swap (rename the
      // whole checkout aside) then fails with EPERM ("swap-failed")
      // because this detached watchdog outlives the killed service.
      cwd: dataDir,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env,
    });
    child.unref();
  } catch (error) {
    console.error('[oc-ru] watchdog spawn failed', error);
  }
}

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port) {
  console.error('OPENCHAMBER_SERVICE_PORT is required');
  process.exit(1);
}

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

function statusSectionRows() {
  const s = patcher.status();
  if (!s.ok) {
    return { rows: [{ kind: 'note', id: 'error', text: 'Не найдены файлы приложения. Укажите путь к assets в панели расширения.', tone: 'warning' }] };
  }
  const coverage = s.coverage ?? { ruKeys: 0, enKeys: 0, left: 0, distinctKeys: 0 };
  const pct = coverage.distinctKeys > 0
    ? Math.round(((coverage.ruKeys + coverage.enKeys) / coverage.distinctKeys) * 100)
    : 0;
  const rows = [
    {
      kind: 'line',
      id: 'state',
      label: 'Интерфейс',
      dot: s.patched ? 'success' : 'warning',
      value: s.patched ? 'Русский включён (слот English)' : 'Английский (оригинал)',
      actions: [s.patched
        ? { kind: 'button', id: 'restore', label: 'Вернуть английский', variant: 'outline' }
        : { kind: 'button', id: 'apply', label: 'Применить русский', variant: 'outline' }],
    },
    {
      kind: 'line',
      id: 'coverage',
      label: 'Перевод',
      content: { kind: 'bar', value: pct },
      value: `${coverage.ruKeys} рус. · ${coverage.enKeys} англ. · ${coverage.left ?? 0} не в словаре`,
    },
  ];
  if (s.restartRequired) {
    rows.push({
      kind: 'note',
      id: 'restart',
      text: `Перевод применён в пользовательскую копию (${s.shadowDir}). Полностью закройте и запустите OpenChamber из меню — лаунчер уже указывает на неё.`,
      tone: 'warning',
    });
  } else if (s.mode === 'shadow') {
    rows.push({
      kind: 'note',
      id: 'shadow',
      text: `Системная сборка только для чтения — перевод живёт в пользовательской копии ${s.shadowDir}.`,
    });
  }
  return { rows };
}

const server = http.createServer((req, res) => {
  if (token && req.headers.authorization !== `Bearer ${token}`) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    try {
      if (url.pathname === '/health') return json(res, 200, { ok: true });
      if (url.pathname === '/status-section') {
        if (req.method === 'POST') {
          const parsed = JSON.parse(body || '{}');
          if (parsed.id === 'apply') patcher.applyPatch();
          else if (parsed.id === 'restore') patcher.restorePatch();
        }
        return json(res, 200, statusSectionRows());
      }
      if (url.pathname === '/status') return json(res, 200, patcher.status());
      if (url.pathname === '/apply' && req.method === 'POST') return json(res, 200, patcher.applyPatch());
      if (url.pathname === '/restore' && req.method === 'POST') return json(res, 200, patcher.restorePatch());
      if (url.pathname === '/set-path' && req.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        return json(res, 200, patcher.setAssetDir(String(parsed.assetDir ?? '').trim()));
      }
      return json(res, 404, { error: 'not-found' });
    } catch (error) {
      return json(res, 500, { error: String(error?.message ?? error) });
    }
  });
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    const state = patcher.readState();
    if (state.main || state.eggs || state.intl || state.asar) patcher.restorePatch();
  } catch (error) {
    console.error('[oc-ru] restore on shutdown failed', error);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(port, '127.0.0.1', () => {
  console.log(`[oc-ru] listening on 127.0.0.1:${port}, data=${dataDir}`);
  spawnWatchdog();
  try {
    const result = patcher.applyPatch();
    console.log('[oc-ru] auto-apply:', JSON.stringify(result));
  } catch (error) {
    console.error('[oc-ru] auto-apply failed', error);
  }
});
