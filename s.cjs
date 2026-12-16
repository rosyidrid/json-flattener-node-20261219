'use strict';
const fs = require('node:fs');

const NEED_QUOTE_RE = /[,"\n\r]/;
const COMMA_MAX = 512;
const COMMA_BASE = ','.repeat(COMMA_MAX);
const COMMA_RUNS = new Array(65);
COMMA_RUNS[0] = '';
for (let i = 1; i <= 64; i++) COMMA_RUNS[i] = COMMA_BASE.slice(0, i);

let cellCap = 0;
let cellCol = null;
let cellVal = null;
let cellCount = 0;
let colMap = null;
let colNames = null;

function growCells() {
  const newCap = cellCap * 2;
  const nc = new Int32Array(newCap);
  nc.set(cellCol);
  cellCol = nc;
  cellVal.length = newCap;
  cellCap = newCap;
}

function assignColId(child) {
  const pfx = child.prefix;
  let cid = colMap.get(pfx);
  if (cid === undefined) {
    cid = colNames.length;
    colMap.set(pfx, cid);
    colNames.push(pfx);
  }
  child.colId = cid;
  return cid;
}

function walkObj(obj, node) {
  let children = node.children;
  if (children === null) {
    children = Object.create(null);
    node.children = children;
  }
  const basePrefix = node.prefix;
  for (const k in obj) {
    const v = obj[k];
    let child = children[k];
    if (child === undefined) {
      child = { colId: -1, prefix: basePrefix === '' ? k : basePrefix + '.' + k, children: null };
      children[k] = child;
    }
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      walkObj(v, child);
    } else {
      let cid = child.colId;
      if (cid === -1) cid = assignColId(child);
      if (v !== null) {
        if (cellCount === cellCap) growCells();
        cellCol[cellCount] = cid;
        cellVal[cellCount] = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
        cellCount++;
      }
    }
  }
}

function appendCommas(line, n) {
  if (n <= 64) return line + COMMA_RUNS[n];
  while (n > COMMA_MAX) {
    line += COMMA_BASE;
    n -= COMMA_MAX;
  }
  if (n > 0) line += COMMA_BASE.slice(0, n);
  return line;
}

function buildHeader(sortedCols, numCols) {
  const hdr = new Array(numCols);
  for (let i = 0; i < numCols; i++) {
    const s = sortedCols[i];
    hdr[i] = NEED_QUOTE_RE.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
  }
  return hdr.join(',') + '\n';
}

function emitDense(nRows, numCols, rowStart, rowEnd, oldToNew, writeStrChunk, initHdr) {
  const rowBuf = new Array(numCols).fill('');
  const lines = [initHdr];
  let approxChars = initHdr.length;

  for (let r = 0; r < nRows; r++) {
    const rStart = rowStart[r];
    const rEnd = rowEnd[r];
    for (let i = rStart; i < rEnd; i++) {
      const v = cellVal[i];
      rowBuf[oldToNew[cellCol[i]]] = NEED_QUOTE_RE.test(v) ? '"' + v.replaceAll('"', '""') + '"' : v;
    }
    const line = rowBuf.join(',') + '\n';
    lines.push(line);
    approxChars += line.length;
    for (let i = rStart; i < rEnd; i++) {
      rowBuf[oldToNew[cellCol[i]]] = '';
    }
    if (approxChars >= 65536) {
      writeStrChunk(lines.join(''));
      lines.length = 0;
      approxChars = 0;
    }
  }
  if (lines.length > 0) writeStrChunk(lines.join(''));
}

function sortLargeRow(tmpOrder, tmpNewCol, m, oldToNew) {
  const sub = tmpOrder.subarray(0, m);
  sub.sort((a, b) => oldToNew[cellCol[a]] - oldToNew[cellCol[b]]);
  for (let i = 0; i < m; i++) tmpNewCol[i] = oldToNew[cellCol[tmpOrder[i]]];
}

function emitRows(nRows, numCols, rowStart, rowEnd, oldToNew, writeStrChunk, initHdr) {
  const lines = [initHdr];
  let approxChars = initHdr.length;
  if (approxChars >= 65536) {
    writeStrChunk(lines.join(''));
    lines.length = 0;
    approxChars = 0;
  }

  let tmpOrder = new Int32Array(256);
  let tmpNewCol = new Int32Array(256);

  for (let r = 0; r < nRows; r++) {
    const rStart = rowStart[r];
    const rEnd = rowEnd[r];
    const m = rEnd - rStart;
    if (m === 0) {
      lines.push(appendCommas('', numCols - 1) + '\n');
      approxChars += numCols;
      if (approxChars >= 65536) {
        writeStrChunk(lines.join(''));
        lines.length = 0;
        approxChars = 0;
      }
      continue;
    }

    if (m > tmpOrder.length) {
      const cap = Math.max(m, tmpOrder.length * 2);
      tmpOrder = new Int32Array(cap);
      tmpNewCol = new Int32Array(cap);
    }
    for (let i = 0; i < m; i++) {
      const idx = rStart + i;
      tmpOrder[i] = idx;
      tmpNewCol[i] = oldToNew[cellCol[idx]];
    }

    if (m <= 64) {
      for (let i = 1; i < m; i++) {
        const curIdx = tmpOrder[i];
        const curCol = tmpNewCol[i];
        let j = i - 1;
        while (j >= 0 && tmpNewCol[j] > curCol) {
          tmpOrder[j + 1] = tmpOrder[j];
          tmpNewCol[j + 1] = tmpNewCol[j];
          j--;
        }
        tmpOrder[j + 1] = curIdx;
        tmpNewCol[j + 1] = curCol;
      }
    } else {
      sortLargeRow(tmpOrder, tmpNewCol, m, oldToNew);
    }

    let line = '';
    let curCol = 0;
    for (let i = 0; i < m; i++) {
      const targetCol = tmpNewCol[i];
      const commas = targetCol - curCol;
      if (commas === 1) {
        line += ',';
      } else if (commas > 1) {
        line = commas <= 64 ? line + COMMA_RUNS[commas] : appendCommas(line, commas);
      }
      curCol = targetCol;
      const v = cellVal[tmpOrder[i]];
      line += NEED_QUOTE_RE.test(v) ? '"' + v.replaceAll('"', '""') + '"' : v;
    }

    const trailing = numCols - 1 - curCol;
    if (trailing > 0) {
      line = trailing <= 64 ? line + COMMA_RUNS[trailing] : appendCommas(line, trailing);
    }
    line += '\n';
    lines.push(line);
    approxChars += numCols + m * 8;
    if (approxChars >= 65536) {
      writeStrChunk(lines.join(''));
      lines.length = 0;
      approxChars = 0;
    }
  }

  if (lines.length > 0) {
    writeStrChunk(lines.join(''));
  }
}

function flattenCore(jsonStr, writeStrChunk) {
  const data = JSON.parse(jsonStr);
  const nRows = data.length;
  if (nRows === 0) {
    writeStrChunk('\n');
    return;
  }

  cellCap = nRows * 8;
  if (cellCap < 1024) cellCap = 1024;
  cellCol = new Int32Array(cellCap);
  cellVal = new Array(cellCap);
  cellCount = 0;
  colMap = new Map();
  colNames = [];

  const root = { colId: -1, prefix: '', children: Object.create(null) };
  const rowStart = new Int32Array(nRows);
  const rowEnd = new Int32Array(nRows);

  for (let r = 0; r < nRows; r++) {
    rowStart[r] = cellCount;
    walkObj(data[r], root);
    rowEnd[r] = cellCount;
  }

  const numCols = colNames.length;
  if (numCols === 0) {
    const chunk = '\n'.repeat(Math.min(nRows + 1, 65536));
    let rem = nRows + 1;
    while (rem > 0) {
      const take = rem > 65536 ? 65536 : rem;
      writeStrChunk(take === chunk.length ? chunk : chunk.slice(0, take));
      rem -= take;
    }
    cellCol = null;
    cellVal = null;
    colMap = null;
    colNames = null;
    return;
  }

  const sortedCols = colNames.slice().sort();
  const oldToNew = new Int32Array(numCols);
  for (let i = 0; i < numCols; i++) {
    oldToNew[colMap.get(sortedCols[i])] = i;
  }

  const hdr = buildHeader(sortedCols, numCols);
  if (numCols <= 128 || cellCount * 4 >= nRows * numCols) {
    emitDense(nRows, numCols, rowStart, rowEnd, oldToNew, writeStrChunk, hdr);
  } else {
    emitRows(nRows, numCols, rowStart, rowEnd, oldToNew, writeStrChunk, hdr);
  }

  cellCol = null;
  cellVal = null;
  colMap = null;
  colNames = null;
}

function flattenBuffer(buf) {
  const chunks = [];
  flattenCore(buf.toString('utf8'), (s) => chunks.push(s));
  return Buffer.from(chunks.join(''), 'utf8');
}

function runLarge(buf, outPath) {
  const fd = fs.openSync(outPath, 'w');
  try {
    flattenCore(buf.toString('utf8'), (s) => fs.writeSync(fd, s));
  } finally {
    fs.closeSync(fd);
  }
}

runLarge.flattenBuffer = flattenBuffer;
module.exports = runLarge;
