// Splits dict/en.json into numbered chunks under dict-work/ so translation
// agents can each take one chunk file and write dict-work/part-NN.json
// with the same keys and Russian values.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const size = Number(process.argv[2] ?? 250);
const root = path.join(import.meta.dirname, '..');
const en = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(path.join(root, 'dict', 'en.json'), 'utf8')));
const keys = Object.keys(en).sort();
const dir = path.join(root, 'dict-work');
await mkdir(dir, { recursive: true });
let index = 0;
for (let i = 0; i < keys.length; i += size, index += 1) {
  const part = Object.fromEntries(keys.slice(i, i + size).map((key) => [key, en[key]]));
  const name = `chunk-${String(index).padStart(2, '0')}.json`;
  await writeFile(path.join(dir, name), `${JSON.stringify(part, null, 2)}\n`, 'utf8');
}
console.log(`wrote ${index} chunks of ~${size} keys to dict-work/`);
