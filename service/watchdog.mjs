// Detached watchdog: spawned by the service on every start. On Windows
// the host kills the service with TerminateProcess, so the service never
// sees SIGTERM there — this watchdog polls the service pid and, once it is
// gone, restores the original chunks. On POSIX the service's own SIGTERM
// handler usually beats it; the restore is idempotent either way, and a
// hash mismatch (upstream updated the chunk meanwhile) is never
// overwritten, only our recorded patched output is rolled back.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPatcher } from './patcher.mjs';

const watchPid = Number(process.env.OC_RU_WATCH_PID);
const pkgRoot = process.env.OC_RU_PKGROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR;
if (!watchPid || !dataDir) process.exit(2);

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const tick = () => {
  if (alive(watchPid)) return false;
  try {
    const patcher = createPatcher({ pkgRoot, dataDir, execPath: process.execPath });
    const state = patcher.readState();
    if (state.main || state.eggs || state.intl || state.asar) {
      patcher.restorePatch();
    }
  } catch { /* best effort */ }
  return true;
};

setInterval(() => {
  if (tick()) process.exit(0);
}, 1500);
// Absolute lifetime cap so a leaked watchdog cannot outlive a week.
setTimeout(() => process.exit(0), 7 * 24 * 60 * 60 * 1000);
