// Minimal JS string-literal scanner for the built locale chunk.
//
// The chunk is a plain data module: object literals of string keys and
// string values plus one export statement. We never eval it. The scanner
// walks the source, records every string literal with its span, and the
// transformer rewrites the value literal of every "key": "value" pair whose
// key exists in the Russian overlay (or the English snapshot). Duplicate
// copies of the dictionary inside one chunk are all rewritten.

const KEY_PATTERN = /^[A-Za-z0-9_.\-]+$/;

export function decodeString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const esc = raw[i + 1];
    if (esc === undefined) break;
    i += 1;
    switch (esc) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'v': out += '\v'; break;
      case '0': out += '\0'; break;
      case '\n': break;
      case 'x': {
        out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 3), 16) || 0);
        i += 2;
        break;
      }
      case 'u': {
        if (raw[i + 1] === '{') {
          const close = raw.indexOf('}', i + 2);
          const stop = close === -1 ? raw.length : close;
          out += String.fromCodePoint(parseInt(raw.slice(i + 2, stop), 16) || 0);
          i = stop;
        } else {
          out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16) || 0);
          i += 4;
        }
        break;
      }
      default: out += esc; break;
    }
  }
  return out;
}

const REGEX_PREFIX_CHARS = '(,=:[!&|?{};~+-*%<>^';
const REGEX_PREFIX_WORDS = new Set(['return', 'typeof', 'case', 'delete', 'void', 'in', 'of', 'instanceof', 'new', 'yield', 'await', 'else', 'do']);

export function scanStrings(source) {
  const tokens = [];
  let i = 0;
  let prevSig = '';
  let prevWord = '';
  const noteChar = (c) => {
    if (/[A-Za-z0-9_$]/.test(c)) { prevWord += c; }
    else if (!/\s/.test(c)) { prevSig = c; prevWord = ''; }
  };
  while (i < source.length) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === '/') {
      // Regex literal vs division: heuristic on the previous significant
      // token. Without this, quotes inside regexes derail the scanner on
      // large mixed code+data chunks.
      const isRegex = prevSig === '' || REGEX_PREFIX_CHARS.includes(prevSig) || REGEX_PREFIX_WORDS.has(prevWord);
      if (isRegex) {
        i += 1;
        let inClass = false;
        while (i < source.length) {
          const c = source[i];
          if (c === '\\') { i += 2; continue; }
          if (c === '\n') break;
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { i += 1; break; }
          i += 1;
        }
        while (i < source.length && /[a-z]/.test(source[i])) i += 1; // flags
        prevSig = '/';
        prevWord = '';
        continue;
      }
      prevSig = '/';
      prevWord = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      let raw = '';
      while (j < source.length) {
        const c = source[j];
        if (c === '\\') {
          raw += c;
          if (j + 1 < source.length) raw += source[j + 1];
          j += 2;
          continue;
        }
        if (c === quote) break;
        if (quote !== '`' && c === '\n') break;
        raw += c;
        j += 1;
      }
      tokens.push({ start: i, end: Math.min(j + 1, source.length), quote, value: decodeString(raw) });
      i = j + 1;
      prevSig = quote;
      prevWord = '';
      continue;
    }
    noteChar(ch);
    i += 1;
  }
  return tokens;
}

// Replaces values in every "key":"value" pair. `pick(key)` returns the new
// string or null to keep the original. Returns the new source plus stats.
export function transformChunk(source, pick) {
  const tokens = scanStrings(source);
  const edits = [];
  const seen = new Set();
  const stats = { replacedPairs: 0, distinctKeys: 0, ruKeys: new Set(), enKeys: new Set() };

  for (let t = 0; t + 1 < tokens.length; t += 1) {
    const keyToken = tokens[t];
    if (keyToken.quote === '`' || !KEY_PATTERN.test(keyToken.value)) continue;
    const between = source.slice(keyToken.end, tokens[t + 1].start);
    if (!/^\s*:\s*$/.test(between)) continue;
    const valueToken = tokens[t + 1];
    // Template-literal values (long multiline strings) are fine to replace
    // unless they contain a real ${} expression.
    if (valueToken.quote === '`' && source.slice(valueToken.start + 1, valueToken.end - 1).includes('${')) continue;
    const key = keyToken.value;
    seen.add(key);
    const replacement = pick(key);
    if (replacement && replacement.kind === 'ru') stats.ruKeys.add(key);
    if (replacement && replacement.kind === 'en') stats.enKeys.add(key);
    if (!replacement) continue;
    edits.push({ start: valueToken.start, end: valueToken.end, text: JSON.stringify(replacement.text) });
    stats.replacedPairs += 1;
    t += 1;
  }

  stats.distinctKeys = seen.size;
  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    out += source.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  out += source.slice(cursor);
  return { source: out, stats };
}

// Reads the current value of each wanted key from a chunk source (first
// occurrence wins). Used to tell an original chunk from a patched one.
export function readValues(source, wantedKeys) {
  const tokens = scanStrings(source);
  const found = new Map();
  for (let t = 0; t + 1 < tokens.length; t += 1) {
    const keyToken = tokens[t];
    if (!wantedKeys.has(keyToken.value) || found.has(keyToken.value)) continue;
    const between = source.slice(keyToken.end, tokens[t + 1].start);
    if (!/^\s*:\s*$/.test(between)) continue;
    found.set(keyToken.value, tokens[t + 1].value);
  }
  return found;
}
