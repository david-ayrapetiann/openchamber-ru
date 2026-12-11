// Core patch/restore logic, shared by the HTTP service (main.js) and the
// detached watchdog (watchdog.mjs). See README for the model.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transformChunk } from './chunk.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function createPatcher({ pkgRoot, dataDir, execPath }) {
  const backupDir = path.join(dataDir, 'backup');
  fs.mkdirSync(backupDir, { recursive: true });

  const loadJson = (name) => JSON.parse(fs.readFileSync(path.join(pkgRoot, 'dict', name), 'utf8'));
  const ruDict = loadJson('ru.json');
  const enDict = loadJson('en.json');
  const eggsRu = loadJson('eggs-ru.json');
  const menuPairs = loadJson('menu.json');

  const statePath = () => path.join(dataDir, 'state.json');
  const configPath = () => path.join(dataDir, 'config.json');
  const readState = () => {
    try { return JSON.parse(fs.readFileSync(statePath(), 'utf8')); } catch { return {}; }
  };
  const writeState = (state) => fs.writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  const readConfig = () => {
    try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch { return {}; }
  };

  function candidateAssetDirs() {
    const dirs = [];
    const configured = readConfig().assetDir || process.env.OPENCHAMBER_RU_ASSETS;
    if (configured) dirs.push(configured);
    const execDir = path.dirname(execPath);
    dirs.push(path.join(execDir, 'resources', 'web-dist', 'assets'));
    dirs.push(path.join(execDir, '..', 'Resources', 'web-dist', 'assets'));
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      dirs.push(path.join(localAppData, 'Programs', '@openchamberelectron', 'resources', 'web-dist', 'assets'));
      dirs.push(path.join(localAppData, 'Programs', 'OpenChamber', 'resources', 'web-dist', 'assets'));
    }
    dirs.push(path.join(os.homedir(), '.local', 'share', 'openchamber', 'resources', 'web-dist', 'assets'));
    dirs.push('/Applications/OpenChamber.app/Contents/Resources/web-dist/assets');
    dirs.push('/opt/OpenChamber/resources/web-dist/assets');
    dirs.push('/usr/lib/openchamber/resources/web-dist/assets');
    return dirs;
  }

  function locateAssetsDir() {
    for (const dir of candidateAssetDirs()) {
      try {
        if (fs.existsSync(path.join(path.dirname(dir), 'index.html')) && fs.existsSync(dir)) return dir;
      } catch { /* keep looking */ }
    }
    return null;
  }

  function locateChunks(assetsDir) {
    const names = fs.readdirSync(assetsDir).filter((name) => /^uk-[\w-]+\.js$/.test(name));
    let main = null;
    let eggs = null;
    for (const name of names) {
      const full = path.join(assetsDir, name);
      const stat = fs.statSync(full);
      if (stat.size > 200_000) {
        const head = fs.readFileSync(full, 'utf8').slice(0, 200_000);
        if (head.includes('"mobile.connect.account.noMachines"')) main = name;
      } else if (stat.size < 50_000) {
        const head = fs.readFileSync(full, 'utf8').slice(0, 20_000);
        if (head.includes('draftTitle')) eggs = name;
      }
    }
    return { main, eggs };
  }

  const pick = (key) => {
    if (Object.hasOwn(ruDict, key)) return { kind: 'ru', text: ruDict[key] };
    if (Object.hasOwn(enDict, key)) return { kind: 'en', text: enDict[key] };
    return null;
  };

  function atomicWrite(file, content) {
    const tmp = `${file}.ru-tmp-${process.pid}`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  }

  function backupFile(name, bytes) {
    const hash = sha256(bytes).slice(0, 16);
    const backupName = `${name}.${hash}.orig`;
    const backupPath = path.join(backupDir, backupName);
    if (!fs.existsSync(backupPath)) fs.writeFileSync(backupPath, bytes);
    return { backupName, originalHash: sha256(bytes) };
  }

  // The server sends hashed assets as `public, max-age=31536000, immutable`,
  // so Electron's HTTP cache happily serves the pre-patch chunk for a year.
  // After a successful patch we delete cache entries that name the chunk,
  // forcing a refetch on the next window reload. Best effort: locked or
  // missing files are skipped. Manual runs pinned via OPENCHAMBER_RU_ASSETS
  // (tests) never touch the real profile cache.
  function bustHttpCache(chunkNames) {
    if (process.env.OPENCHAMBER_RU_ASSETS) return 0;
    const roots = [];
    if (process.platform === 'win32' && process.env.APPDATA) {
      roots.push(path.join(process.env.APPDATA, 'OpenChamber', 'Cache', 'Cache_Data'));
    } else if (process.platform === 'darwin') {
      roots.push(path.join(os.homedir(), 'Library', 'Application Support', 'OpenChamber', 'Cache', 'Cache_Data'));
    } else {
      roots.push(path.join(os.homedir(), '.config', 'OpenChamber', 'Cache', 'Cache_Data'));
    }
    let deleted = 0;
    for (const dir of roots) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        const file = path.join(dir, name);
        try {
          const stat = fs.statSync(file);
          if (!stat.isFile() || stat.size > 8 * 1024 * 1024) continue;
          const content = fs.readFileSync(file, 'utf8');
          if (chunkNames.some((chunk) => content.includes(chunk))) {
            fs.unlinkSync(file);
            deleted += 1;
          }
        } catch { /* locked or vanished: skip */ }
      }
    }
    return deleted;
  }

  // The Intl locale map (uk -> "uk-UA") lives in the main index chunk.
  // Repointing it to ru-RU makes every date/month/number format Russian
  // while the UI locale stays "uk".
  function locateIntlChunk(assetsDir) {
    // The Intl map lives in the entry chunk; checking index-*.js first
    // avoids a synchronous scan of every asset on each apply (panel lag).
    const names = fs.readdirSync(assetsDir).filter((n) => n.endsWith('.js'));
    names.sort((a, b) => Number(b.startsWith('index-')) - Number(a.startsWith('index-')));
    for (const name of names) {
      const full = path.join(assetsDir, name);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile() || stat.size > 12 * 1024 * 1024) continue;
        const content = fs.readFileSync(full, 'utf8');
        if (/uk\s*:\s*["'](uk-UA|ru-RU)["']/.test(content)) return name;
      } catch { /* keep looking */ }
    }
    return null;
  }

  // Native menus (Electron menu/tray/context labels) live in app.asar.
  // The asar header carries an integrity hash, so the archive must keep
  // its exact size and layout: we overwrite each Ukrainian label in place
  // with the Russian text padded with trailing spaces to the same byte
  // length. The header (and therefore the integrity hash) is untouched.
  // Labels whose Russian form is longer than the Ukrainian original are
  // skipped and stay Ukrainian. Main-process menus rebuild at app start,
  // so the change shows after the next launch.
  function locateAsar(assetsDir) {
    const candidates = [
      path.join(path.dirname(path.dirname(assetsDir)), 'app.asar'),
      path.join(path.dirname(execPath), 'resources', 'app.asar'),
    ];
    for (const candidate of candidates) {
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* keep looking */ }
    }
    return null;
  }

  // The Electron main bundle stores non-ASCII string literals as
  // \uXXXX escapes, so lengths and searches happen in that encoding:
  // every Cyrillic character costs 6 bytes on both sides.
  const escapeBytes = (str) => {
    let out = '';
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      if (cp >= 128) out += `\\u${cp.toString(16).padStart(4, '0')}`;
      else if (ch === '"') out += '\\"';
      else if (ch === '\\') out += '\\\\';
      else out += ch;
    }
    return Buffer.from(out, 'ascii');
  };

  const padded = (uk, ru) => {
    const ukBuf = escapeBytes(uk);
    const ruBuf = escapeBytes(ru);
    if (ruBuf.length > ukBuf.length) return null;
    return Buffer.concat([ruBuf, Buffer.alloc(ukBuf.length - ruBuf.length, 0x20)]);
  };

  function applyAsarPatch(assetsDir, state) {
    const asarPath = locateAsar(assetsDir);
    if (!asarPath) return { patched: false, count: 0 };
    const buffer = fs.readFileSync(asarPath);
    // Keep patches from earlier applies (expanded dictionaries): restore
    // must be able to roll back every byte we ever changed in this asar.
    const patches = state.asar?.file === path.basename(asarPath) ? [...state.asar.patches] : [];
    const knownOffsets = new Set(patches.map((p) => p.offset));
    const fd = fs.openSync(asarPath, 'r+');
    try {
      const writeAt = (offset, bytes) => fs.writeSync(fd, bytes, 0, bytes.length, offset);
      for (const [uk, ru] of Object.entries(menuPairs)) {
        const replacement = padded(uk, ru);
        if (!replacement) continue;
        const ukBuf = escapeBytes(uk);
        let from = 0;
        for (;;) {
          const at = buffer.indexOf(ukBuf, from);
          if (at === -1) break;
          const prev = at > 0 ? buffer[at - 1] : 0;
          const next = buffer[at + ukBuf.length];
          if (prev === 0x22 && next === 0x22 && !knownOffsets.has(at)) {
            writeAt(at, replacement);
            replacement.copy(buffer, at);
            patches.push({ offset: at, length: ukBuf.length, uk, ru });
            knownOffsets.add(at);
          }
          from = at + ukBuf.length;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    if (patches.length === 0) return { patched: false, count: 0 };
    state.asar = { file: path.basename(asarPath), patches, patchedAt: new Date().toISOString() };
    return { patched: true, count: patches.length };
  }

  function restoreAsarPatch(assetsDir, state) {
    const entry = state.asar;
    if (!entry?.patches?.length) return null;
    const asarPath = locateAsar(assetsDir);
    if (!asarPath) return { slot: 'asar', status: 'missing-file' };
    const buffer = fs.readFileSync(asarPath);
    const fd = fs.openSync(asarPath, 'r+');
    let restored = 0;
    try {
      for (const patch of entry.patches) {
        const expected = padded(patch.uk, patch.ru);
        const current = buffer.subarray(patch.offset, patch.offset + patch.length);
        if (expected && current.equals(expected)) {
          fs.writeSync(fd, escapeBytes(patch.uk), 0, patch.length, patch.offset);
          restored += 1;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    delete state.asar;
    return { slot: 'asar', status: restored > 0 ? 'restored' : 'already-original' };
  }

  function applyPatch() {
    const assetsDir = locateAssetsDir();
    if (!assetsDir) return { ok: false, error: 'assets-dir-not-found', hint: 'Установите путь к web-dist/assets в панели расширения.' };
    const { main, eggs } = locateChunks(assetsDir);
    if (!main) return { ok: false, error: 'uk-main-chunk-not-found', assetsDir };

    const state = readState();
    const mainPath = path.join(assetsDir, main);
    const current = fs.readFileSync(mainPath);
    const currentHash = sha256(current);

    let coverage = state.main?.coverage ?? null;
    const mainAlready = state.main?.file === main && state.main?.patchedHash === currentHash;
    if (!mainAlready) {
      const { backupName, originalHash } = backupFile(main, current);
      const source = current.toString('utf8');
      const { source: patchedSource, stats } = transformChunk(source, pick);
      if (patchedSource === source) {
        // Already patched but state was lost (crash between write and state
        // save): adopt an earlier backup of this chunk as the original.
        const existing = fs.readdirSync(backupDir)
          .filter((name) => name.startsWith(`${main}.`) && name.endsWith('.orig'))
          .map((name) => ({ name, hash: sha256(fs.readFileSync(path.join(backupDir, name))) }))
          .find((entry) => entry.hash !== currentHash);
        if (!existing) return { ok: false, error: 'no-changes', assetsDir, main };
        coverage = {
          distinctKeys: stats.distinctKeys,
          ruKeys: stats.ruKeys.size,
          enKeys: stats.enKeys.size,
          ukLeft: 0,
        };
        state.main = {
          file: main,
          backupName: existing.name,
          originalHash: existing.hash,
          patchedHash: currentHash,
          coverage,
          patchedAt: new Date().toISOString(),
          adopted: true,
        };
      } else {
        atomicWrite(mainPath, patchedSource);
        coverage = {
          distinctKeys: stats.distinctKeys,
          ruKeys: stats.ruKeys.size,
          enKeys: stats.enKeys.size,
          ukLeft: stats.distinctKeys - stats.ruKeys.size - stats.enKeys.size,
        };
        state.main = {
          file: main,
          backupName,
          originalHash,
          patchedHash: sha256(Buffer.from(patchedSource, 'utf8')),
          coverage,
          patchedAt: new Date().toISOString(),
        };
      }
    } else if (state.main?.backupName) {
      // Dictionary update: regenerate the patched chunk from the original
      // backup so new/changed translations reach an already-patched file.
      try {
        const backupBytes = fs.readFileSync(path.join(backupDir, state.main.backupName));
        const { source: regenerated, stats } = transformChunk(backupBytes.toString('utf8'), pick);
        if (sha256(Buffer.from(regenerated, 'utf8')) !== currentHash) {
          atomicWrite(mainPath, regenerated);
          coverage = {
            distinctKeys: stats.distinctKeys,
            ruKeys: stats.ruKeys.size,
            enKeys: stats.enKeys.size,
            ukLeft: stats.distinctKeys - stats.ruKeys.size - stats.enKeys.size,
          };
          state.main = {
            ...state.main,
            patchedHash: sha256(Buffer.from(regenerated, 'utf8')),
            coverage,
            patchedAt: new Date().toISOString(),
          };
        }
      } catch { /* backup gone: keep current patched file as-is */ }
    }

    if (eggs) {
      const eggsPath = path.join(assetsDir, eggs);
      const eggsCurrent = fs.readFileSync(eggsPath);
      const eggsHash = sha256(eggsCurrent);
      const eggsModule = `const e=${JSON.stringify(eggsRu)};export{e as copy};\n`;
      if (!(state.eggs?.file === eggs && state.eggs?.patchedHash === eggsHash)) {
        const eggsBackup = backupFile(eggs, eggsCurrent);
        atomicWrite(eggsPath, eggsModule);
        state.eggs = { file: eggs, ...eggsBackup, patchedHash: sha256(Buffer.from(eggsModule, 'utf8')) };
      }
    }

    const intlName = locateIntlChunk(assetsDir);
    let intlPatched = false;
    if (intlName) {
      const intlPath = path.join(assetsDir, intlName);
      const intlCurrent = fs.readFileSync(intlPath);
      const intlHash = sha256(intlCurrent);
      const intlAlready = state.intl?.file === intlName && state.intl?.patchedHash === intlHash;
      if (!intlAlready) {
        const intlSource = intlCurrent.toString('utf8');
        if (/uk\s*:\s*["']uk-UA["']/.test(intlSource)) {
          const intlBackup = backupFile(intlName, intlCurrent);
          const replaced = intlSource.replace(/(uk\s*:\s*["'])uk-UA(["'])/g, '$1ru-RU$2');
          atomicWrite(intlPath, replaced);
          state.intl = { file: intlName, ...intlBackup, patchedHash: sha256(Buffer.from(replaced, 'utf8')) };
          intlPatched = true;
        }
      }
    }

    const asarResult = applyAsarPatch(assetsDir, state);
    const cacheBusted = bustHttpCache([main, eggs, intlName].filter(Boolean));
    writeState(state);
    return { ok: true, already: mainAlready && !intlPatched && !asarResult.patched, assetsDir, main, eggs, intl: intlName, intlPatched, asar: asarResult, patched: true, coverage, cacheBusted };
  }

  function restorePatch() {
    const assetsDir = locateAssetsDir();
    if (!assetsDir) return { ok: false, error: 'assets-dir-not-found' };
    const state = readState();
    const results = [];
    const asarResult = restoreAsarPatch(assetsDir, state);
    if (asarResult) results.push(asarResult);
    for (const slot of ['main', 'eggs', 'intl']) {
      const entry = state[slot];
      if (!entry?.file) continue;
      const file = path.join(assetsDir, entry.file);
      if (!fs.existsSync(file)) { results.push({ slot, status: 'missing-file' }); continue; }
      const currentHash = sha256(fs.readFileSync(file));
      if (currentHash === entry.originalHash) { results.push({ slot, status: 'already-original' }); continue; }
      if (currentHash !== entry.patchedHash) {
        results.push({ slot, status: 'upstream-changed-kept' });
        continue;
      }
      const backup = fs.readFileSync(path.join(backupDir, entry.backupName));
      atomicWrite(file, backup);
      results.push({ slot, status: 'restored' });
      delete state[slot];
    }
    writeState(state);
    return { ok: true, results };
  }

  function status() {
    const assetsDir = locateAssetsDir();
    const state = readState();
    if (!assetsDir) return { ok: false, error: 'assets-dir-not-found', execPath, dataDir };
    const { main, eggs } = locateChunks(assetsDir);
    let patched = false;
    if (main) {
      const currentHash = sha256(fs.readFileSync(path.join(assetsDir, main)));
      patched = state.main?.file === main && state.main?.patchedHash === currentHash;
    }
    return {
      ok: true,
      patched,
      assetsDir,
      main,
      eggs,
      coverage: state.main?.coverage ?? null,
      dict: { ru: Object.keys(ruDict).length, en: Object.keys(enDict).length },
      dataDir,
    };
  }

  function setAssetDir(assetDir) {
    const config = readConfig();
    if (assetDir) config.assetDir = assetDir; else delete config.assetDir;
    fs.writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    return { ok: true, assetDir: config.assetDir ?? null };
  }

  return { applyPatch, restorePatch, status, setAssetDir, readState };
}
