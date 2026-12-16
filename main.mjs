import fs from 'node:fs';

const CHUNK_SIZE = 262144;
const COMMA_CACHE = new Array(256);
COMMA_CACHE[0] = '';
for (let i = 1; i < 256; i++) COMMA_CACHE[i] = COMMA_CACHE[i - 1] + ',';

function commas(n) {
  return n < 256 ? COMMA_CACHE[n] : ','.repeat(n);
}

function csvField(s) {
  if (s.indexOf(',') !== -1 || s.indexOf('"') !== -1 || s.indexOf('\n') !== -1 || s.indexOf('\r') !== -1) {
    return s.indexOf('"') !== -1 ? '"' + s.replaceAll('"', '""') + '"' : '"' + s + '"';
  }
  return s;
}

/**
 * Flatten a JSON array buffer into dotted CSV, streaming output in fixed-size chunks.
 */
function flattenCore(inBuf, writeChunk) {
  const data = JSON.parse(inBuf.toString('utf8'));
  const nRows = data.length;
  if (nRows === 0) {
    writeChunk('\n');
    return;
  }

  const colMap = new Map();
  const colNames = [];
  const rows = new Array(nRows);

  function walk(obj, prefix, row) {
    for (const k in obj) {
      const v = obj[k];
      const col = prefix === '' ? k : prefix + '.' + k;
      if (v !== null && typeof v === 'object') {
        if (Array.isArray(v)) {
          let cid = colMap.get(col);
          if (cid === undefined) {
            cid = colNames.length;
            colMap.set(col, cid);
            colNames.push(col);
          }
          row.push(cid, JSON.stringify(v));
        } else {
          walk(v, col, row);
        }
      } else {
        let cid = colMap.get(col);
        if (cid === undefined) {
          cid = colNames.length;
          colMap.set(col, cid);
          colNames.push(col);
        }
        row.push(cid, v === null ? '' : typeof v === 'string' ? v : String(v));
      }
    }
  }

  for (let i = 0; i < nRows; i++) {
    const row = [];
    walk(data[i], '', row);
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

  let tmpIdx = new Float64Array(64);
  let denseSeen = null;
  let denseVal = null;
  let stamp = 0;

  for (let r = 0; r < nRows; r++) {
    const row = rows[r];
    const len = row.length;
    if (len === 0) {
      out += commas(numCols - 1) + '\n';
      if (out.length >= CHUNK_SIZE) {
        writeChunk(out);
        out = '';
      }
      continue;
    }

    const m = len >> 1;
    if (m === 1) {
      const targetCol = oldToNew[row[0]];
      out += commas(targetCol) + csvField(row[1]) + commas(numCols - 1 - targetCol) + '\n';
      if (out.length >= CHUNK_SIZE) {
        writeChunk(out);
        out = '';
      }
      continue;
    }

    // Dense row fast-path: O(m + numCols) scatter-emit without sorting
    if (m > 32 && m * 4 >= numCols) {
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
      if (out.length >= CHUNK_SIZE) {
        writeChunk(out);
        out = '';
      }
      continue;
    }

    if (m > tmpIdx.length) {
      tmpIdx = new Float64Array(Math.max(m, tmpIdx.length * 2));
    }
    // Pack (newColId, originalOrder) so duplicate dotted paths resolve last-write-wins
    for (let i = 0; i < m; i++) {
      tmpIdx[i] = oldToNew[row[i * 2]] * 4194304 + i;
    }
    if (m <= 32) {
      for (let i = 1; i < m; i++) {
        const key = tmpIdx[i];
        let j = i - 1;
        while (j >= 0 && tmpIdx[j] > key) {
          tmpIdx[j + 1] = tmpIdx[j];
          j--;
        }
        tmpIdx[j + 1] = key;
      }
    } else {
      tmpIdx.subarray(0, m).sort();
    }

    let curCol = 0;
    for (let i = 0; i < m; i++) {
      const packed = tmpIdx[i];
      const targetCol = Math.floor(packed / 4194304);
      if (i + 1 < m && Math.floor(tmpIdx[i + 1] / 4194304) === targetCol) continue;
      const origIdx = packed % 4194304;
      const gap = targetCol - curCol;
      if (gap > 0) out += commas(gap);
      curCol = targetCol;
      out += csvField(row[origIdx * 2 + 1]);
    }
    const trailing = numCols - 1 - curCol;
    if (trailing > 0) out += commas(trailing);
    out += '\n';

    if (out.length >= CHUNK_SIZE) {
      writeChunk(out);
      out = '';
    }
  }

  if (out.length > 0) writeChunk(out);
}

/**
 * Flatten a JSON array buffer directly to an open file descriptor in 256 KiB chunks.
 */
export function flattenToFd(inBuf, fd) {
  flattenCore(inBuf, (chunk) => {
    fs.writeSync(fd, chunk);
  });
}

/**
 * Flatten a JSON array buffer and return the resulting CSV as a single Buffer.
 */
export function flattenBuffer(inBuf) {
  const chunks = [];
  flattenCore(inBuf, (chunk) => {
    chunks.push(Buffer.from(chunk, 'utf8'));
  });
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

if (process.env.MAKEFUN_LIB_ONLY !== '1') {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const files = fs.readdirSync(inputDir);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f.endsWith('.in')) {
      const inBuf = fs.readFileSync(inputDir + '/' + f);
      const fd = fs.openSync(outputDir + '/' + f.slice(0, -3) + '.out', 'w');
      try {
        flattenToFd(inBuf, fd);
      } finally {
        fs.closeSync(fd);
      }
      break;
    }
  }
}
