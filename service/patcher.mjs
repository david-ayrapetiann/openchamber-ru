// Core patch/restore logic, shared by the HTTP service (main.js) and the
// detached watchdog (watchdog.mjs). See README for the model.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transformChunk, decodeString } from './chunk.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function createPatcher({ pkgRoot, dataDir, execPath }) {
  const backupDir = path.join(dataDir, 'backup');
  fs.mkdirSync(backupDir, { recursive: true });

  const loadJson = (name) => JSON.parse(fs.readFileSync(path.join(pkgRoot, 'dict', name), 'utf8'));
  const ruDict = loadJson('ru.json');
  const enDict = loadJson('en.json');
  const eggsRu = loadJson('eggs-ru.json');
  // Target slot is English (since 1.1.0): the Ukrainian locale is left
  // completely untouched. Legacy uk-era installs are restored on the
  // first apply of this version (see applyPatch migration).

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

  // ---------------------------------------------------------------- shadow
  // Windows installs (and user-local installs) are writable, so the patch is
  // written next to the original chunks. A Linux package install lives in
  // /opt and belongs to root: writing there fails with EACCES. Then we keep a
  // user-writable copy of the whole web-dist in ~/.local/share/openchamber/
  // ru-dist, patch that copy, and point OpenChamber at it through
  // OPENCHAMBER_DIST_DIR (the server's own override, see resolveDistPath in
  // the app). The copy is synced from the installed build file by file: a
  // file whose source size/mtime did not change is left alone, so a patched
  // chunk survives the next sync.

  const DEFAULT_SHADOW_DIST = path.join(os.homedir(), '.local', 'share', 'openchamber', 'ru-dist');
  const shadowDir = () => path.resolve(readConfig().distDir || DEFAULT_SHADOW_DIST);
  const distEnvNow = () => {
    const v = typeof process.env.OPENCHAMBER_DIST_DIR === 'string' ? process.env.OPENCHAMBER_DIST_DIR.trim() : '';
    return v ? path.resolve(v) : '';
  };

  function isWritableDir(dir) {
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      const probe = path.join(dir, `.ru-probe-${process.pid}`);
      fs.writeFileSync(probe, '');
      fs.unlinkSync(probe);
      return true;
    } catch {
      return false;
    }
  }

  function listFiles(rootDir, rel = '') {
    const out = [];
    let entries;
    try {
      entries = fs.readdirSync(path.join(rootDir, rel), { withFileTypes: true });
    } catch {
      return out;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...listFiles(rootDir, r));
      else if (e.isFile()) out.push(r);
    }
    return out;
  }

  /** Copy the installed web-dist into the shadow, touching only files that changed upstream. */
  function syncShadow(sourceDist, targetDist) {
    const manifestPath = path.join(targetDist, '.sync.json');
    let manifest = {};
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { /* first sync */ }
    const sourceFiles = listFiles(sourceDist);
    const seen = new Set();
    let copied = 0;
    for (const rel of sourceFiles) {
      const src = path.join(sourceDist, rel);
      const dst = path.join(targetDist, rel);
      const st = fs.statSync(src);
      const sig = `${st.size}:${Math.round(st.mtimeMs)}`;
      seen.add(rel);
      if (manifest[rel] === sig && fs.existsSync(dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      try { fs.utimesSync(dst, st.atime, st.mtime); } catch { /* cosmetic */ }
      manifest[rel] = sig;
      copied++;
    }
    let removed = 0;
    for (const rel of Object.keys(manifest)) {
      if (seen.has(rel)) continue;
      try {
        fs.rmSync(path.join(targetDist, rel), { force: true });
        delete manifest[rel];
        removed++;
      } catch { /* keep the entry, try next time */ }
    }
    fs.mkdirSync(targetDist, { recursive: true });
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, 'utf8');
    return { copied, removed, files: sourceFiles.length };
  }

  // A user-level .desktop file with the same id shadows the system one, so
  // launching OpenChamber from the menu starts it with OPENCHAMBER_DIST_DIR.
  // Linux only: macOS and Windows never need the shadow.
  function writeLauncher(distDir) {
    if (process.platform !== 'linux') return null;
    const dir = path.join(os.homedir(), '.local', 'share', 'applications');
    const file = path.join(dir, 'openchamber-desktop.desktop');
    const content = [
      '[Desktop Entry]',
      'Name=OpenChamber',
      `Exec=env OPENCHAMBER_DIST_DIR=${distDir} openchamber-desktop %U`,
      'MimeType=x-scheme-handler/openchamber;',
      'Terminal=false',
      'Type=Application',
      'Icon=openchamber',
      'StartupWMClass=openchamber',
      'Comment=Agentic Development Environment based on OpenCode AI agent',
      'Categories=Development;',
      '',
    ].join('\n');
    try {
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return { file, changed: false };
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      return { file, changed: true };
    } catch (e) {
      return { file, changed: false, error: String(e?.message ?? e) };
    }
  }

  /** Where the patch can actually be written: the installed assets, or the shadow. */
  function writablePlan() {
    const found = locateAssetsDir();
    if (!found) return { ok: false, error: 'assets-dir-not-found', hint: 'Установите путь к web-dist/assets в панели расширения.' };
    const shadow = shadowDir();
    const usingShadow = found === shadow || found.startsWith(`${shadow}${path.sep}`);
    if (!usingShadow && isWritableDir(found)) return { ok: true, assetsDir: found, mode: 'direct' };
    if (usingShadow && !isWritableDir(found)) return { ok: false, error: 'shadow-not-writable', assetsDir: found };
    if (!usingShadow && readConfig().shadow !== true) {
      // The installed copy is root-owned. OPENCHAMBER_DIST_DIR does not move
      // the desktop app's dist (its main computes it from resources), so a
      // silent shadow copy would "patch" files the app never reads. Refuse
      // and tell the truth instead; the user runs a user-owned copy of the
      // app (scripts/update-app-copy.sh) or makes this folder writable.
      return {
        ok: false,
        error: 'assets-not-writable',
        assetsDir: found,
        hint: `Нет прав на запись в ${found}. Запустите пользовательскую копию приложения (scripts/update-app-copy.sh в терминале) или выполните: sudo chown -R $USER "${path.dirname(path.dirname(found))}"`,
      };
    }

    const config = readConfig();
    const sourceAssets = usingShadow
      ? (config.sourceAssetsDir || null)
      : found;
    const sourceDist = sourceAssets ? path.dirname(sourceAssets) : null;
    const sourceValid = !!sourceDist && fs.existsSync(path.join(sourceDist, 'index.html'));
    if (usingShadow && !sourceValid) {
      // shadow already carries everything; patch it as is
      return { ok: true, assetsDir: found, mode: 'shadow', shadow, resync: null };
    }
    if (!sourceValid) return { ok: false, error: 'assets-dir-not-found', hint: 'Установите путь к web-dist/assets в панели расширения.' };

    const resync = syncShadow(sourceDist, shadow);
    const shadowAssets = path.join(shadow, 'assets');
    if (config.assetDir !== shadowAssets || config.sourceAssetsDir !== sourceAssets) {
      config.assetDir = shadowAssets;
      config.sourceAssetsDir = sourceAssets;
      fs.writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    }
    const launcher = writeLauncher(shadow);
    return { ok: true, assetsDir: shadowAssets, mode: 'shadow', shadow, sourceAssets, resync, launcher };
  }

  function shadowInfo(assetsDir) {
    const shadow = shadowDir();
    const usingShadow = !!assetsDir && (assetsDir === shadow || assetsDir.startsWith(`${shadow}${path.sep}`));
    const env = distEnvNow();
    return {
      mode: usingShadow ? 'shadow' : 'direct',
      shadowDir: usingShadow ? shadow : null,
      sourceAssetsDir: readConfig().sourceAssetsDir ?? null,
      launchedWithDistEnv: usingShadow ? env === shadow : null,
      restartRequired: usingShadow ? env !== shadow : false,
    };
  }

  // English is the static fallback dictionary: the bundler stores it
  // inline in one large chunk (object `en:{...}`), not in a lazy en-*.js
  // module like the other locales. The English eggs copy lives as an
  // object literal in the main entry chunk. Locate both by probe strings
  // (exact snapshot pairs / eggs object opener) among the large chunks.
  function locateChunks(assetsDir) {
    // Probes in both languages: after patching, the holder no longer
    // contains the English pairs (and the entry chunk no longer contains
    // the English eggs object), but status/apply must still find them.
    const pairOf = (dict, k) => (dict[k] ? `${JSON.stringify(k)}:${JSON.stringify(dict[k])}` : null);
    const probes = ['mobile.connect.account.noMachines', 'aboutDialog.footerNote', 'common.language.english']
      .flatMap((k) => [pairOf(enDict, k), pairOf(ruDict, k)])
      .filter(Boolean);
    const eggsProbes = [
      'draftTitle:{everyday:[',
      '"draftTitle":{"everyday":[',
      JSON.stringify(eggsRu?.thinking?.[0] ?? ''),
    ].filter(Boolean);
    let main = null;
    let eggs = null;
    const names = fs.readdirSync(assetsDir).filter((n) => n.endsWith('.js'));
    names.sort((a, b) => {
      try { return fs.statSync(path.join(assetsDir, b)).size - fs.statSync(path.join(assetsDir, a)).size; }
      catch { return 0; }
    });
    for (const name of names) {
      if (main && eggs) break;
      try {
        const full = path.join(assetsDir, name);
        const stat = fs.statSync(full);
        if (stat.size < 300_000 || stat.size > 12 * 1024 * 1024) continue;
        const content = fs.readFileSync(full, 'utf8');
        if (!main && probes.some((p) => content.includes(p))) main = name;
        if (!eggs && eggsProbes.some((p) => content.includes(p))) eggs = name;
      } catch { /* keep looking */ }
    }
    return { main, eggs };
  }

  // English eggs copy is an object literal in the entry chunk:
  //   XX={draftTitle:{everyday:[...],...},...,thinking:[...]}
  // Replace the whole balanced object with the Russian copy (same shape).
  function replaceEggsObject(source) {
    const at = source.indexOf('draftTitle:{everyday:[');
    if (at === -1) return null;
    const start = at - 1;
    if (source[start] !== '{') return null;
    let depth = 0;
    let i = start;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        const quote = ch;
        i += 1;
        while (i < source.length) {
          if (source[i] === '\\') { i += 2; continue; }
          if (source[i] === quote) { i += 1; break; }
          i += 1;
        }
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const span = source.slice(start, i + 1);
          if (!span.includes('thinking') || !span.includes('netDeletionCommit')) return null;
          return source.slice(0, start) + JSON.stringify(eggsRu) + source.slice(i + 1);
        }
      }
      i += 1;
    }
    return null;
  }

  const pick = (key) => {
    if (Object.hasOwn(ruDict, key)) return { kind: 'ru', text: ruDict[key] };
    if (Object.hasOwn(enDict, key)) return { kind: 'en', text: enDict[key] };
    return null;
  };

  // Safety net for the large holder chunk: the sequential scanner can
  // miss pairs where regex literals or template code derail tokenization.
  // For every dictionary key the scanner did not already replace, find
  // the `"key":` occurrence directly and rewrite its literal.
  function fillMissingKeys(source, stats) {
    let out = source;
    for (const key of Object.keys(ruDict)) {
      if (stats.ruKeys.has(key)) continue;
      const replacement = ruDict[key];
      for (const q of ['"', "'", '`']) {
        const needle = `${q}${key}${q}:`;
        let idx = out.indexOf(needle);
        let handled = false;
        while (idx !== -1 && !handled) {
          let i = idx + needle.length;
          while (i < out.length && /\s/.test(out[i])) i += 1;
          const quote = out[i];
          if (quote === '"' || quote === "'" || quote === '`') {
            let j = i + 1;
            let raw = '';
            while (j < out.length) {
              const c = out[j];
              if (c === '\\') { raw += c + (out[j + 1] ?? ''); j += 2; continue; }
              if (c === quote) break;
              if (quote !== '`' && c === '\n') break;
              raw += c;
              j += 1;
            }
            if (out[j] === quote) {
              const isTemplateExpr = quote === '`' && raw.includes('${');
              if (!isTemplateExpr) {
                if (decodeString(raw) !== replacement) {
                  out = out.slice(0, i) + JSON.stringify(replacement) + out.slice(j + 1);
                  stats.replacedPairs += 1;
                }
                stats.ruKeys.add(key);
                stats.distinctKeys += 1;
                handled = true;
              }
            }
          }
          idx = out.indexOf(needle, idx + needle.length);
        }
        if (handled) break;
      }
    }
    return out;
  }

  function transformMain(source) {
    const { source: transformed, stats } = transformChunk(source, pick);
    if (stats.ruKeys.size < Object.keys(ruDict).length) {
      return { source: fillMissingKeys(transformed, stats), stats };
    }
    return { source: transformed, stats };
  }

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

  // A backup can itself be patched content: if state was lost while a
  // chunk was patched, a later apply backs up the patched bytes as the
  // "original" (backupFile above), and a blind restore would reinstall
  // the patch as if it were pristine (this poisoned legacy uk backups:
  // the recorded original was already-Russian uk content). Detect by
  // content — Russian canary pair in a holder chunk, Russian eggs word
  // in an eggs chunk — same idea as the intl self-heal in applyPatch.
  function looksPatchedContent(slot, bytes) {
    const text = bytes.toString('utf8');
    const canary = 'mobile.connect.account.noMachines';
    if (ruDict[canary] && text.includes(`${JSON.stringify(canary)}:${JSON.stringify(ruDict[canary])}`)) return true;
    if (slot === 'eggs' && eggsRu?.thinking?.[0] && text.includes(JSON.stringify(eggsRu.thinking[0]))) return true;
    return false;
  }

  function pristineBackupFor(slot, file, excludeName) {
    try {
      return fs.readdirSync(backupDir)
        .filter((n) => n.startsWith(`${file}.`) && n.endsWith('.orig') && n !== excludeName)
        .sort()
        .find((n) => !looksPatchedContent(slot, fs.readFileSync(path.join(backupDir, n)))) ?? null;
    } catch { return null; }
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

  // The Intl locale map (en -> "en-US") lives in the main index chunk.
  // Repointing the English entry to ru-RU makes every date/month/number
  // format Russian while the UI locale stays "en".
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
        if (/en\s*:\s*["'](en-US|ru-RU)["']/.test(content)) return name;
      } catch { /* keep looking */ }
    }
    return null;
  }

  // Legacy (uk-era, <= 1.0.x): native menus in app.asar were patched
  // same-length in place. Since 1.1.0 menus are not touched — with the
  // English slot selected they show the original English labels, and the
  // Ukrainian locale (including its menus) stays fully original. The
  // restore path below is kept so upgrades roll those byte patches back.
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
    const plan = writablePlan();
    if (!plan.ok) return plan;
    const assetsDir = plan.assetsDir;
    const { main, eggs } = locateChunks(assetsDir);
    if (!main) return { ok: false, error: 'en-main-chunk-not-found', assetsDir };

    // Migration from the uk-slot era (<= 1.0.x): if state still points at
    // Ukrainian chunks or asar menu patches, roll them back first so the
    // Ukrainian locale is original again, then patch the English slot.
    let state = readState();
    let migrated = false;
    if (state.main?.file?.startsWith('uk-') || state.eggs?.file?.startsWith('uk-') || state.asar?.patches?.length) {
      restorePatch();
      migrated = true;
      state = readState();
    }
    const mainPath = path.join(assetsDir, main);
    const current = fs.readFileSync(mainPath);
    const currentHash = sha256(current);

    let coverage = state.main?.coverage ?? null;
    const mainAlready = state.main?.file === main && state.main?.patchedHash === currentHash;
    if (!mainAlready) {
      const { backupName, originalHash } = backupFile(main, current);
      const source = current.toString('utf8');
      const { source: patchedSource, stats } = transformMain(source);
      if (patchedSource === source) {
        // Already patched but state was lost (crash between write and state
        // save): adopt an earlier backup of this chunk as the original.
        const existing = fs.readdirSync(backupDir)
          .filter((name) => name.startsWith(`${main}.`) && name.endsWith('.orig'))
          .map((name) => ({ name, hash: sha256(fs.readFileSync(path.join(backupDir, name))) }))
          .find((entry) => entry.hash !== currentHash
            && !looksPatchedContent('main', fs.readFileSync(path.join(backupDir, entry.name))));
        if (!existing) return { ok: false, error: 'no-changes', assetsDir, main };
        coverage = {
          distinctKeys: stats.distinctKeys,
          ruKeys: stats.ruKeys.size,
          enKeys: stats.enKeys.size,
          left: 0,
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
        const finalSource = eggs === main ? (replaceEggsObject(patchedSource) ?? patchedSource) : patchedSource;
        atomicWrite(mainPath, finalSource);
        coverage = {
          distinctKeys: stats.distinctKeys,
          ruKeys: stats.ruKeys.size,
          enKeys: stats.enKeys.size,
          left: stats.distinctKeys - stats.ruKeys.size - stats.enKeys.size,
        };
        state.main = {
          file: main,
          backupName,
          originalHash,
          patchedHash: sha256(Buffer.from(finalSource, 'utf8')),
          coverage,
          patchedAt: new Date().toISOString(),
        };
      }
    } else if (state.main?.backupName) {
      // Dictionary update: regenerate the patched chunk from the original
      // backup so new/changed translations reach an already-patched file.
      try {
        const backupBytes = fs.readFileSync(path.join(backupDir, state.main.backupName));
        const { source: dictRegenerated, stats } = transformMain(backupBytes.toString('utf8'));
        const regenerated = eggs === main ? (replaceEggsObject(dictRegenerated) ?? dictRegenerated) : dictRegenerated;
        if (sha256(Buffer.from(regenerated, 'utf8')) !== currentHash) {
          atomicWrite(mainPath, regenerated);
          coverage = {
            distinctKeys: stats.distinctKeys,
            ruKeys: stats.ruKeys.size,
            enKeys: stats.enKeys.size,
            left: stats.distinctKeys - stats.ruKeys.size - stats.enKeys.size,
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

    if (eggs && eggs !== main) {
      const eggsPath = path.join(assetsDir, eggs);
      const eggsCurrent = fs.readFileSync(eggsPath);
      const eggsHash = sha256(eggsCurrent);
      const eggsAlready = state.eggs?.file === eggs && state.eggs?.patchedHash === eggsHash;
      if (!eggsAlready) {
        const transformed = replaceEggsObject(eggsCurrent.toString('utf8'));
        if (transformed) {
          const eggsBackup = backupFile(eggs, eggsCurrent);
          atomicWrite(eggsPath, transformed);
          state.eggs = { file: eggs, ...eggsBackup, patchedHash: sha256(Buffer.from(transformed, 'utf8')) };
        } else if (state.eggs?.file === eggs && state.eggs?.backupName) {
          // Dictionary update: regenerate the patched eggs object from backup.
          try {
            const backupBytes = fs.readFileSync(path.join(backupDir, state.eggs.backupName));
            const regenerated = replaceEggsObject(backupBytes.toString('utf8'));
            if (regenerated && sha256(Buffer.from(regenerated, 'utf8')) !== eggsHash) {
              atomicWrite(eggsPath, regenerated);
              state.eggs = { ...state.eggs, patchedHash: sha256(Buffer.from(regenerated, 'utf8')) };
            }
          } catch { /* backup gone: keep current file as-is */ }
        } else {
          // Eggs already patched but state was lost: adopt an earlier
          // backup of this chunk that still has the English eggs object.
          try {
            const existing = fs.readdirSync(backupDir)
              .filter((name) => name.startsWith(`${eggs}.`) && name.endsWith('.orig'))
              .map((name) => ({ name, hash: sha256(fs.readFileSync(path.join(backupDir, name))) }))
              .find((entry) => entry.hash !== eggsHash
                && fs.readFileSync(path.join(backupDir, entry.name), 'utf8').includes('draftTitle:{everyday:['));
            if (existing) {
              state.eggs = { file: eggs, backupName: existing.name, originalHash: existing.hash, patchedHash: eggsHash, adopted: true };
            }
          } catch { /* leave unpatched state as-is */ }
        }
      } else if (state.eggs?.backupName) {
        // Eggs dictionary update: regenerate from the pristine backup.
        try {
          const backupBytes = fs.readFileSync(path.join(backupDir, state.eggs.backupName));
          const regenerated = replaceEggsObject(backupBytes.toString('utf8'));
          if (regenerated && sha256(Buffer.from(regenerated, 'utf8')) !== eggsHash) {
            atomicWrite(eggsPath, regenerated);
            state.eggs = { ...state.eggs, patchedHash: sha256(Buffer.from(regenerated, 'utf8')) };
          }
        } catch { /* backup gone: keep current file as-is */ }
      }
    }

    const intlName = locateIntlChunk(assetsDir);
    let intlPatched = false;
    if (intlName) {
      const intlPath = path.join(assetsDir, intlName);
      const intlCurrent = fs.readFileSync(intlPath);
      const currentSource = intlCurrent.toString('utf8');
      // Desired state: en -> ru-RU, and uk back at its original uk-UA
      // (undoes the legacy uk-era patch if the source still has it).
      const desiredOf = (src) => src
        .replace(/(en\s*:\s*["'])en-US(["'])/g, '$1ru-RU$2')
        .replace(/(uk\s*:\s*["'])ru-RU(["'])/g, '$1uk-UA$2');
      const originalOf = (src) => src
        .replace(/(en\s*:\s*["'])ru-RU(["'])/g, '$1en-US$2')
        .replace(/(uk\s*:\s*["'])ru-RU(["'])/g, '$1uk-UA$2');
      let desired = null;
      let backupInfo = null;
      if (state.intl?.file === intlName && state.intl?.backupName) {
        try {
          const backupBytes = fs.readFileSync(path.join(backupDir, state.intl.backupName));
          const backupText = backupBytes.toString('utf8');
          const corrected = originalOf(backupText);
          // Legacy state may point at a uk-era patched file as its
          // "original"; repoint the backup at the true original so a
          // later restore also brings uk dates back to uk-UA.
          backupInfo = corrected !== backupText
            ? backupFile(intlName, Buffer.from(corrected, 'utf8'))
            : { backupName: state.intl.backupName, originalHash: state.intl.originalHash };
          desired = desiredOf(corrected);
        } catch { /* fall through to in-place transform */ }
      }
      if (!desired) desired = desiredOf(currentSource);
      if (desired !== currentSource) {
        if (!backupInfo) backupInfo = backupFile(intlName, Buffer.from(originalOf(currentSource), 'utf8'));
        atomicWrite(intlPath, desired);
        state.intl = { file: intlName, ...backupInfo, patchedHash: sha256(Buffer.from(desired, 'utf8')) };
        intlPatched = true;
      } else if (backupInfo && state.intl?.backupName !== backupInfo.backupName) {
        // File already in desired state, but the recorded backup was a
        // legacy patched copy: persist the corrected backup pointer.
        state.intl = { file: intlName, ...backupInfo, patchedHash: sha256(intlCurrent) };
      }
    }

    const cacheBusted = bustHttpCache([main, eggs, intlName].filter(Boolean));
    writeState(state);
    return { ok: true, already: mainAlready && !intlPatched && !migrated, migrated, assetsDir, main, eggs, intl: intlName, intlPatched, patched: true, coverage, cacheBusted };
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
      // Guard poisoned backups (see looksPatchedContent): if the recorded
      // backup is itself patched content, fall back to another pristine
      // backup of the same file; with none, keep file and state untouched.
      let backupBytes = null;
      try { backupBytes = fs.readFileSync(path.join(backupDir, entry.backupName)); } catch { /* no backup on disk */ }
      if (backupBytes && looksPatchedContent(slot, backupBytes)) {
        const pristine = pristineBackupFor(slot, entry.file, entry.backupName);
        if (!pristine) { results.push({ slot, status: 'backup-looks-patched' }); continue; }
        backupBytes = fs.readFileSync(path.join(backupDir, pristine));
      }
      const effectiveOriginalHash = backupBytes ? sha256(backupBytes) : entry.originalHash;
      if (currentHash === effectiveOriginalHash) { results.push({ slot, status: 'already-original' }); continue; }
      if (currentHash !== entry.patchedHash) {
        results.push({ slot, status: 'upstream-changed-kept' });
        continue;
      }
      if (!backupBytes) { results.push({ slot, status: 'missing-backup' }); continue; }
      atomicWrite(file, backupBytes);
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
      targetLocale: 'en',
      assetsDir,
      main,
      eggs,
      coverage: state.main?.coverage ?? null,
      dict: { ru: Object.keys(ruDict).length, en: Object.keys(enDict).length },
      dataDir,
      writable: isWritableDir(assetsDir),
      ...(isWritableDir(assetsDir) ? {} : { hint: 'Нет прав на запись в assets: запустите scripts/update-app-copy.sh и откройте OpenChamber из меню (пользовательская копия приложения).' }),
      ...shadowInfo(assetsDir),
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
