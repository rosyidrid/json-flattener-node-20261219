import fs from 'node:fs';
import path from 'node:path';
import { flattenJsonToCsvOracle } from './oracle.mjs';

process.env.MAKEFUN_LIB_ONLY = '1';
const mod = await import('../main.ts');
const { flattenBuffer } = mod.default || mod;

const KIT_DIR = '/Users/ridho/My Project/make.fun/json-flattener-node/kit/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce-kit';
const p1Buf = fs.readFileSync(path.join(KIT_DIR, 'examples/input/p1-practice.in'));

// Build a synthetic ~2.5 MB deep/mixed/wide benchmark
function makeSynthetic(rowsCount) {
  const rows = [];
  for (let i = 0; i < rowsCount; i++) {
    rows.push({
      id: i,
      ts: '2026-12-15T12:00:00.000Z',
      level: i % 3 === 0 ? 'INFO' : 'WARN',
      msg: i % 10 === 0 ? 'hello, "world"\nline2' : 'normal log message without escapes',
      user: {
        name: 'User ' + i,
        email: `u${i}@example.com`,
        addr: { city: 'Jakarta', zip: 12345, geo: { lat: -6.2, lng: 106.8 } },
      },
      tags: ['alpha', 'beta', i, true, null],
      metrics: { a: 1.5, b: 1e-7, c: 1e+21, d: false, e: null },
    });
  }
  return Buffer.from(JSON.stringify(rows), 'utf8');
}

const synBuf = makeSynthetic(8000); // ~2.5 MB

function bench(name, fn, buf, warmup = 3, iters = 15) {
  for (let i = 0; i < warmup; i++) fn(buf);
  const times = [];
  for (let i = 0; i < iters; i++) {
    const t0 = process.hrtime.bigint();
    const out = fn(buf);
    const t1 = process.hrtime.bigint();
    if (out.length === 0) throw new Error('empty');
    times.push(Number(t1 - t0) / 1000); // µs
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  const min = times[0];
  console.log(`${name}: median=${median.toFixed(0)} µs, min=${min.toFixed(0)} µs (${(buf.length / 1024).toFixed(0)} KB)`);
  return median;
}

console.log('--- p1-practice.in ---');
const o1 = bench('Oracle', flattenJsonToCsvOracle, p1Buf);
const f1 = bench('Fast  ', flattenBuffer, p1Buf);
console.log(`Speedup: ${(o1 / f1).toFixed(2)}x\n`);

console.log('--- Synthetic ~2.5 MB ---');
const o2 = bench('Oracle', flattenJsonToCsvOracle, synBuf);
const f2 = bench('Fast  ', flattenBuffer, synBuf);
console.log(`Speedup: ${(o2 / f2).toFixed(2)}x\n`);
