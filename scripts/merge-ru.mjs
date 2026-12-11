// Merges dict-work/part-NN.json files into dict/ru.json. Validates:
// - every part key exists in dict/en.json
// - placeholders {name} match the English source exactly
// - no empty values
// Prints coverage and writes dict/ru.json sorted by key.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const en = await readJson(path.join(root, 'dict', 'en.json'));

const dir = path.join(root, 'dict-work');
const files = (await readdir(dir)).filter((name) => /^part-\d+\.json$/.test(name)).sort();
const merged = {};
const problems = [];
const placeholders = (text) => {
  const found = [];
  const rest = String(text).replace(/\{([A-Za-z0-9_]+),\s*plural,((?:[^{}]|\{[^{}]*\})*)\}/g, (_m, name) => {
    found.push(name);
    return '';
  });
  for (const m of rest.matchAll(/\{([^{}]+)\}/g)) found.push(m[1]);
  return found.sort().join(',');
};

for (const file of files) {
  const part = await readJson(path.join(dir, file));
  for (const [key, value] of Object.entries(part)) {
    if (!(key in en)) { problems.push(`${file}: unknown key ${key}`); continue; }
    if (typeof value !== 'string' || (!value.trim() && en[key].trim())) { problems.push(`${file}: empty value for ${key}`); continue; }
    if (placeholders(value) !== placeholders(en[key])) {
      problems.push(`${file}: placeholder mismatch ${key}: en=${placeholders(en[key])} ru=${placeholders(value)}`);
      continue;
    }
    if (key in merged) problems.push(`${file}: duplicate key ${key}`);
    merged[key] = value;
  }
}

const sorted = Object.fromEntries(Object.keys(merged).sort().map((key) => [key, merged[key]]));
await writeFile(path.join(root, 'dict', 'ru.json'), `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');

const total = Object.keys(en).length;
console.log(`parts: ${files.length}, translated: ${Object.keys(sorted).length}/${total} (${((Object.keys(sorted).length / total) * 100).toFixed(1)}%)`);
if (problems.length) {
  console.log(`problems (${problems.length}):`);
  for (const problem of problems.slice(0, 50)) console.log(`  ${problem}`);
  process.exitCode = 1;
}
