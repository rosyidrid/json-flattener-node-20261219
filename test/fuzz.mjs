import fs from 'node:fs';
import path from 'node:path';
import { flattenJsonToCsvOracle } from './oracle.mjs';

// Deterministic PRNG (Mulberry32)
function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NASTY_KEYS = [
  'a', 'b', 'c', '10', '2', '1', 'Zebra', 'alpha', 'a-b', 'a.b', 'a0',
  '__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty',
  'say,"hi"', 'line\nbreak', 'cr\rbreak', 'tab\tkey', '  spaces  ',
  'é', '😀', '', '𐐷', 'z\uffff', 'dot.key.here', ',', '"', '""',
  'long_' + 'x'.repeat(200),
];

const NASTY_STRINGS = [
  '', ' ', '  padded  ', '\t', ',', '"', '""', 'a,b', 'she said "hi"',
  'one\ntwo', 'a\rb', 'crlf\r\nline', 'slash / back \\', 'ctrl\u0001\u001f',
  'é after z', 'emoji 😀🎉🚀', 'private \ue000 use', 'astral 𝄞 music',
  'quotes " and , commas \n and \r\n', 'x'.repeat(2300),
];

const NUMBERS = [
  0, 1, -1, 42, -2.5, 0.000001, 1e-7, 1e+21, 9007199254740991, -9007199254740991,
  3.141592653589793, 1.23e-10, 1e+25,
];

function escapeJsonString(str, rng, forceEscapes) {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x0c) out += '\\f';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (code === 0x09) out += '\\t';
    else if (code === 0x2f && rng() < 0.3) out += '\\/';
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        if (forceEscapes && rng() < 0.25) {
          const h1 = code.toString(16).padStart(4, '0');
          const h2 = low.toString(16).padStart(4, '0');
          out += '\\u' + (rng() < 0.5 ? h1.toUpperCase() : h1);
          out += '\\u' + (rng() < 0.5 ? h2.toUpperCase() : h2);
        } else {
          out += str[i] + str[i + 1];
        }
        i++;
      } else {
        out += str[i];
      }
    } else if (code < 0x20 || (forceEscapes && rng() < 0.25)) {
      const hex = code.toString(16).padStart(4, '0');
      out += '\\u' + (rng() < 0.5 ? hex.toUpperCase() : hex);
    } else {
      out += str[i];
    }
  }
  out += '"';
  return out;
}

function genArrayValue(rng, depth) {
  const kind = rng();
  if (depth >= 6 || kind < 0.25) return NUMBERS[Math.floor(rng() * NUMBERS.length)];
  if (kind < 0.5) return NASTY_STRINGS[Math.floor(rng() * NASTY_STRINGS.length)];
  if (kind < 0.65) return rng() < 0.5 ? null : rng() < 0.5;
  if (kind < 0.85) {
    const len = Math.floor(rng() * 5);
    const arr = [];
    for (let i = 0; i < len; i++) arr.push(genArrayValue(rng, depth + 1));
    return arr;
  }
  // Plain object inside array (per spec: no whole-number keys)
  const obj = Object.create(null);
  const count = Math.floor(rng() * 4);
  for (let i = 0; i < count; i++) {
    const k = 'k_' + i + (rng() < 0.2 ? '_😀' : '');
    obj[k] = genArrayValue(rng, depth + 1);
  }
  return obj;
}

function serializeWithNoise(val, rng, indentMode, forceEscapes) {
  const ws = () => {
    if (indentMode === 0) return '';
    if (indentMode === 1) return rng() < 0.5 ? ' ' : '\n  ';
    const chars = [' ', '\t', '\n', '\r\n'];
    const n = Math.floor(rng() * 3);
    let s = '';
    for (let i = 0; i < n; i++) s += chars[Math.floor(rng() * chars.length)];
    return s;
  };

  if (val === null) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (typeof val === 'string') return escapeJsonString(val, rng, forceEscapes);
  if (Array.isArray(val)) {
    // Inside an array, JSON.stringify form with optional whitespace between tokens
    if (val.length === 0) return '[' + ws() + ']';
    let s = '[' + ws();
    for (let i = 0; i < val.length; i++) {
      if (i > 0) s += ws() + ',' + ws();
      // Note: inside arrays, JSON.stringify writes strings normally, but we can still use JSON.stringify(val[i]) or insert whitespace between tokens
      const raw = JSON.stringify(val[i]);
      if (indentMode === 2 && (typeof val[i] === 'object' && val[i] !== null)) {
        // Re-serialize nested array/object with whitespace between tokens
        s += serializeArrayItemWithWs(val[i], ws);
      } else {
        s += raw;
      }
    }
    s += ws() + ']';
    return s;
  }
  // Plain object
  const keys = Object.keys(val);
  if (keys.length === 0) return '{' + ws() + '}';
  let s = '{' + ws();
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) s += ws() + ',' + ws();
    const k = keys[i];
    s += escapeJsonString(k, rng, forceEscapes) + ws() + ':' + ws() + serializeWithNoise(val[k], rng, indentMode, forceEscapes);
  }
  s += ws() + '}';
  return s;
}

function serializeArrayItemWithWs(val, ws) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return '[' + ws() + ']';
    let s = '[' + ws();
    for (let i = 0; i < val.length; i++) {
      if (i > 0) s += ws() + ',' + ws();
      s += serializeArrayItemWithWs(val[i], ws);
    }
    return s + ws() + ']';
  }
  const keys = Object.keys(val);
  if (keys.length === 0) return '{' + ws() + '}';
  let s = '{' + ws();
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) s += ws() + ',' + ws();
    s += JSON.stringify(keys[i]) + ws() + ':' + ws() + serializeArrayItemWithWs(val[keys[i]], ws);
  }
  return s + ws() + '}';
}

function genCase(rng, caseIdx) {
  const numRows = caseIdx < 50 ? Math.floor(rng() * 5) : 1 + Math.floor(rng() * 25);
  const rows = [];
  const usedColsPerRow = [];

  for (let r = 0; r < numRows; r++) {
    const rowCols = new Set();
    const row = Object.create(null);

    function fillObj(obj, prefix, depth) {
      if (depth > 32) return;
      const numFields = depth === 2 ? Math.floor(rng() * 8) : 1 + Math.floor(rng() * 3);
      for (let f = 0; f < numFields; f++) {
        const k = NASTY_KEYS[Math.floor(rng() * NASTY_KEYS.length)];
        if (k in obj) continue;
        const fullCol = prefix === '' ? k : `${prefix}.${k}`;
        // Ensure no row gives two values for one column name, and no prefix conflicts
        let conflict = false;
        for (const existing of rowCols) {
          if (existing === fullCol || existing.startsWith(fullCol + '.') || fullCol.startsWith(existing + '.')) {
            conflict = true;
            break;
          }
        }
        if (conflict) continue;

        const roll = rng();
        if (depth < 31 && roll < 0.25) {
          const child = Object.create(null);
          if (rng() < 0.85) {
            fillObj(child, fullCol, depth + 1);
          }
          obj[k] = child;
        } else {
          rowCols.add(fullCol);
          if (roll < 0.35) obj[k] = null;
          else if (roll < 0.5) obj[k] = NUMBERS[Math.floor(rng() * NUMBERS.length)];
          else if (roll < 0.6) obj[k] = rng() < 0.5;
          else if (roll < 0.82) obj[k] = NASTY_STRINGS[Math.floor(rng() * NASTY_STRINGS.length)];
          else obj[k] = genArrayValue(rng, 1);
        }
      }
    }

    fillObj(row, '', 2);
    rows.push(row);
    usedColsPerRow.push(rowCols);
  }

  // Also test explicit 32-level deep chain on some cases
  if (caseIdx % 50 === 0 && rows.length > 0) {
    let cur = Object.create(null);
    let leaf = cur;
    for (let d = 3; d <= 31; d++) {
      const next = Object.create(null);
      leaf['d' + d] = next;
      leaf = next;
    }
    leaf['end'] = 'deep32';
    rows[0]['deep_chain_32'] = cur;
  }

  const indentMode = caseIdx % 3;
  const forceEscapes = caseIdx % 2 === 0;
  const wsOuter = indentMode === 2 ? ' \n\t\r\n ' : indentMode === 1 ? '\n' : '';
  let json = wsOuter + '[';
  for (let i = 0; i < rows.length; i++) {
    if (i > 0) json += ',' + wsOuter;
    json += serializeWithNoise(rows[i], rng, indentMode, forceEscapes);
  }
  json += ']' + wsOuter;
  return Buffer.from(json, 'utf8');
}

export function runFuzz(fn, count = 1500) {
  const rng = makeRng(20261219);
  const KIT_DIR = '/Users/ridho/My Project/make.fun/json-flattener-node/kit/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce-kit';
  const EXAMPLES_IN = path.join(KIT_DIR, 'examples/input');
  const EXAMPLES_REF = path.join(KIT_DIR, 'examples/reference');

  // Test public examples first
  const exFiles = fs.readdirSync(EXAMPLES_IN).filter((f) => f.endsWith('.in')).sort();
  for (const file of exFiles) {
    const id = file.slice(0, -3);
    const input = fs.readFileSync(path.join(EXAMPLES_IN, file));
    const expected = fs.readFileSync(path.join(EXAMPLES_REF, `${id}.out`));
    const actual = fn(input);
    if (!actual.equals(expected)) {
      console.error(`FAIL on public example ${id}`);
      console.error('Expected len:', expected.length, 'Actual len:', actual.length);
      console.error('Expected:', JSON.stringify(expected.toString('utf8').slice(0, 300)));
      console.error('Actual:', JSON.stringify(actual.toString('utf8').slice(0, 300)));
      process.exit(1);
    }
  }
  console.log(`Passed all ${exFiles.length} public examples.`);

  // Fuzz cases
  for (let i = 0; i < count; i++) {
    const input = genCase(rng, i);
    const expected = flattenJsonToCsvOracle(input);
    const actual = fn(input);
    if (!actual.equals(expected)) {
      console.error(`FAIL on fuzz case #${i} (input len=${input.length})`);
      fs.writeFileSync('/tmp/fuzz_fail_input.json', input);
      fs.writeFileSync('/tmp/fuzz_fail_expected.csv', expected);
      fs.writeFileSync('/tmp/fuzz_fail_actual.csv', actual);
      console.error('Saved failing case to /tmp/fuzz_fail_*');
      process.exit(1);
    }
  }
  console.log(`Passed all ${count} fuzz cases!`);
}
