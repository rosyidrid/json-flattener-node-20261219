'use strict';
const fs = require('node:fs');

function csvField(s) {
  if (s.indexOf(',') !== -1 || s.indexOf('"') !== -1 || s.indexOf('\n') !== -1 || s.indexOf('\r') !== -1) {
    return '"' + s.replaceAll('"', '""') + '"';
  }
  return s;
}

function flattenTiny(buf) {
  const data = JSON.parse(buf.toString('utf8'));
  const nRows = data.length;
  if (nRows === 0) return '\n';

  const colSet = new Set();
  const rows = new Array(nRows);

  function walk(obj, prefix, rowMap) {
    for (const k in obj) {
      const v = obj[k];
      const col = prefix === '' ? k : prefix + '.' + k;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, col, rowMap);
      } else {
        colSet.add(col);
        rowMap.set(col, v === null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
    }
  }

  for (let i = 0; i < nRows; i++) {
    const rowMap = new Map();
    walk(data[i], '', rowMap);
    rows[i] = rowMap;
  }

  const cols = Array.from(colSet).sort();
  const nCols = cols.length;
  if (nCols === 0) return '\n'.repeat(nRows + 1);

  const lines = new Array(1 + nRows);
  const hdr = new Array(nCols);
  for (let j = 0; j < nCols; j++) hdr[j] = csvField(cols[j]);
  lines[0] = hdr.join(',');

  for (let i = 0; i < nRows; i++) {
    const rowMap = rows[i];
    const cells = new Array(nCols);
    for (let j = 0; j < nCols; j++) {
      const v = rowMap.get(cols[j]);
      cells[j] = v === undefined ? '' : csvField(v);
    }
    lines[i + 1] = cells.join(',');
  }
  return lines.join('\n') + '\n';
}

if (process.env.MAKEFUN_LIB_ONLY === '1') {
  module.exports = {
    flattenTinyBuffer: (buf) => Buffer.from(flattenTiny(buf), 'utf8'),
    flattenLargeBuffer: (buf) => require('./s.cjs').flattenBuffer(buf),
    flattenBuffer: (buf) => (buf.length < 32768 ? Buffer.from(flattenTiny(buf), 'utf8') : require('./s.cjs').flattenBuffer(buf)),
  };
} else {
  const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const files = fs.readdirSync(inDir);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f.endsWith('.in')) {
      const buf = fs.readFileSync(inDir + '/' + f);
      const outPath = outDir + '/' + f.slice(0, -3) + '.out';
      if (buf.length < 32768) {
        fs.writeFileSync(outPath, flattenTiny(buf));
      } else {
        require('./s.cjs')(buf, outPath);
      }
      break;
    }
  }
}
