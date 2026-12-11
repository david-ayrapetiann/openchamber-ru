// Extracts the English UI dictionary from an OpenChamber upstream checkout
// into dict/en.json. Usage:
//   bun scripts/extract-en.mjs <path-to-upstream-checkout>
// The snapshot is the fallback layer: at patch time every key gets
// ru.json value ?? en.json value. Regenerate it after each upstream update
// worth following, then translate the new keys into dict/ru.json.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const upstream = process.argv[2];
if (!upstream) {
  console.error('usage: bun scripts/extract-en.mjs <path-to-upstream-checkout>');
  process.exit(2);
}

const enModule = path.join(
  upstream,
  'packages/ui/src/lib/i18n/messages/en.ts',
);
const { dict } = await import(pathToFileURL(enModule).href);

const sorted = Object.fromEntries(
  Object.keys(dict).sort().map((key) => [key, dict[key]]),
);

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dict');
await mkdir(outDir, { recursive: true });
const out = path.join(outDir, 'en.json');
await writeFile(out, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
console.log(`wrote ${out}: ${Object.keys(sorted).length} keys`);
