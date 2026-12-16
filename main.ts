const fs = require('node:fs');

const CHUNK_SIZE = 65536;
let COMMA_STR = ',';
while (COMMA_STR.length < 2048) COMMA_STR += COMMA_STR;

function commas(n) {
  return n <= 2048 ? COMMA_STR.slice(0, n) : ','.repeat(n);
}

function csvField(s) {
  if (s.indexOf(',') !== -1 || s.indexOf('"') !== -1 || s.indexOf('\n') !== -1 || s.indexOf('\r') !== -1) {
    return s.indexOf('"') !== -1 ? '"' + s.replaceAll('"', '""') + '"' : '"' + s + '"';
  }
  return s;
}

/**
 * Flatten a JSON array string into dotted CSV, streaming output in chunks.
 */
function flattenCore(jsonStr, writeChunk) {
  const data = JSON.parse(jsonStr);
  const nRows = data.length;
  if (nRows === 0) {
    writeChunk('\n');
    return;
  }

  const colMap = new Map();
  const colNames = [];
  const root = { colId: -1, children: new Map() };
  const rows = new Array(nRows);

  function getChild(node, k) {
    let ch = node.children;
    if (ch === null) {
      ch = new Map();
      node.children = ch;
    }
    let child = ch.get(k);
    if (child === undefined) {
      child = { colId: -1, children: null };
      ch.set(k, child);
    }
    return child;
  }

  function getColId(node, prefix, k) {
    const child = getChild(node, k);
    let cid = child.colId;
    if (cid === -1) {
      const colName = prefix === '' ? k : prefix + '.' + k;
      const existing = colMap.get(colName);
      if (existing !== undefined) {
        cid = existing;
      } else {
        cid = colNames.length;
        colMap.set(colName, cid);
        colNames.push(colName);
      }
      child.colId = cid;
    }
    return cid;
  }

  function walk(obj, node, prefix, row) {
    for (const k in obj) {
      const v = obj[k];
      if (v !== null && typeof v === 'object') {
        if (Array.isArray(v)) {
          row.push(getColId(node, prefix, k), JSON.stringify(v));
        } else {
          walk(v, getChild(node, k), prefix === '' ? k : prefix + '.' + k, row);
        }
      } else {
        row.push(getColId(node, prefix, k), v === null ? '' : typeof v === 'string' ? v : String(v));
      }
    }
  }

  for (let i = 0; i < nRows; i++) {
    const row = [];
    walk(data[i], root, '', row);
    rows[i] = row;
  }

  const numCols = colNames.length;
  if (numCols === 0) {
    let out = '';
    for (let i = 0; i <= nRows; i++) {
      out += '\n';
      if (out.length >= CHUNK_SIZE) {
        writeChunk(out);
        out = '';
      }
    }
    if (out.length > 0) writeChunk(out);
    return;
  }

  const sortedNames = colNames.slice().sort();
  const oldToNew = new Int32Array(numCols);
  for (let i = 0; i < numCols; i++) {
    oldToNew[colMap.get(sortedNames[i])] = i;
  }

  let out = '';
  for (let i = 0; i < numCols; i++) {
    if (i > 0) out += ',';
    out += csvField(sortedNames[i]);
    if (out.length >= CHUNK_SIZE) {
      writeChunk(out);
      out = '';
    }
  }
  out += '\n';

  const tmpCol = new Int32Array(32);
  const tmpVal = new Array(32);
  let bigOrder = new Int32Array(64);
  let bigCol = new Int32Array(64);
  let denseSeen = null;
  let denseVal = null;
  let stamp = 0;

  for (let r = 0; r < nRows; r++) {
    const row = rows[r];
    const len = row.length;
    if (len === 0) {
      out += commas(numCols - 1) + '\n';
    } else {
      const m = len >> 1;
      if (m === 1) {
        const tc = oldToNew[row[0]];
        out += commas(tc) + csvField(row[1]) + commas(numCols - 1 - tc) + '\n';
      } else if (m <= 32) {
        for (let i = 0; i < m; i++) {
          const c = oldToNew[row[i * 2]];
          const v = row[i * 2 + 1];
          let j = i - 1;
          while (j >= 0 && tmpCol[j] > c) {
            tmpCol[j + 1] = tmpCol[j];
            tmpVal[j + 1] = tmpVal[j];
            j--;
          }
          tmpCol[j + 1] = c;
          tmpVal[j + 1] = v;
        }
        let curCol = 0;
        for (let i = 0; i < m; i++) {
          const tc = tmpCol[i];
          if (i + 1 < m && tmpCol[i + 1] === tc) continue;
          const gap = tc - curCol;
          if (gap > 0) out += commas(gap);
          curCol = tc;
          out += csvField(tmpVal[i]);
        }
        const trailing = numCols - 1 - curCol;
        if (trailing > 0) out += commas(trailing);
        out += '\n';
      } else if (m * 4 >= numCols) {
        if (denseSeen === null) {
          denseSeen = new Int32Array(numCols);
          denseVal = new Array(numCols);
        }
        stamp++;
        for (let i = 0; i < len; i += 2) {
          const nc = oldToNew[row[i]];
          denseSeen[nc] = stamp;
          denseVal[nc] = row[i + 1];
        }
        for (let c = 0; c < numCols; c++) {
          if (c > 0) out += ',';
          if (denseSeen[c] === stamp) out += csvField(denseVal[c]);
        }
        out += '\n';
      } else {
        if (m > bigOrder.length) {
          const cap = Math.max(m, bigOrder.length * 2);
          bigOrder = new Int32Array(cap);
          bigCol = new Int32Array(cap);
        }
        for (let i = 0; i < m; i++) {
          bigOrder[i] = i;
          bigCol[i] = oldToNew[row[i * 2]];
        }
        bigOrder.subarray(0, m).sort((a, b) => bigCol[a] - bigCol[b] || a - b);
        let curCol = 0;
        for (let i = 0; i < m; i++) {
          const idx = bigOrder[i];
          const tc = bigCol[idx];
          if (i + 1 < m && bigCol[bigOrder[i + 1]] === tc) continue;
          const gap = tc - curCol;
          if (gap > 0) out += commas(gap);
          curCol = tc;
          out += csvField(row[idx * 2 + 1]);
        }
        const trailing = numCols - 1 - curCol;
        if (trailing > 0) out += commas(trailing);
        out += '\n';
      }
    }
    if (out.length >= CHUNK_SIZE) {
      writeChunk(out);
      out = '';
    }
  }

  if (out.length > 0) writeChunk(out);
}

/**
 * Flatten a JSON array string directly to an open file descriptor in chunks.
 */
function flattenToFd(inStr, fd) {
  flattenCore(inStr, (chunk) => {
    fs.writeSync(fd, chunk);
  });
}

/**
 * Flatten a JSON array buffer and return the resulting CSV as a single Buffer.
 */
function flattenBuffer(inBuf) {
  const chunks = [];
  flattenCore(inBuf.toString('utf8'), (chunk) => {
    chunks.push(Buffer.from(chunk, 'utf8'));
  });
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

if (process.env.MAKEFUN_LIB_ONLY === '1') {
  module.exports = { flattenToFd, flattenBuffer };
} else {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const files = fs.readdirSync(inputDir);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f.endsWith('.in')) {
      const inStr = fs.readFileSync(inputDir + '/' + f).toString('utf8');
      const fd = fs.openSync(outputDir + '/' + f.slice(0, -3) + '.out', 'w');
      try {
        flattenToFd(inStr, fd);
      } finally {
        fs.closeSync(fd);
      }
      break;
    }
  }
}
