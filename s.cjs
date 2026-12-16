'use strict';
const fs = require('node:fs');

const NEED_QUOTE_RE = /[,"\n\r]/;
const COMMA_MAX = 512;
const COMMA_BASE = ','.repeat(COMMA_MAX);
const COMMA_RUNS = new Array(65);
COMMA_RUNS[0] = '';
for (let i = 1; i <= 64; i++) COMMA_RUNS[i] = COMMA_BASE.slice(0, i);

const PREFIX_THRESHOLD = process.env.MAKEFUN_PREFIX_THRESHOLD !== undefined ? Number(process.env.MAKEFUN_PREFIX_THRESHOLD) : 8_000_000;

let cellCap = 0;
let cellCol = null;
let cellVal = null;
let cellCount = 0;
let colMap = null;
let colNames = null;
let colNodes = null;
let totalPrefixChars = 0;
let giantMode = false;
let segsA = [];
let segsB = [];

function growCells() {
  const newCap = cellCap * 2;
  const nc = new Int32Array(newCap);
  nc.set(cellCol);
  cellCol = nc;
  cellVal.length = newCap;
  cellCap = newCap;
}

function enterGiantMode() {
  giantMode = true;
  colMap = null;
  colNames = null;
}

function assignColId(child) {
  if (giantMode) {
    const cid = colNodes.length;
    colNodes.push(child);
    child.colId = cid;
    return cid;
  }
  const pfx = child.prefix;
  let cid = colMap.get(pfx);
  if (cid === undefined) {
    cid = colNames.length;
    colMap.set(pfx, cid);
    colNames.push(pfx);
    colNodes.push(child);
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
  const baseLen = node.prefixLen;
  for (const k in obj) {
    const v = obj[k];
    let child = children[k];
    if (child === undefined) {
      const pLen = baseLen === 0 ? k.length : baseLen + 1 + k.length;
      totalPrefixChars += pLen;
      if (!giantMode && totalPrefixChars > PREFIX_THRESHOLD) {
        enterGiantMode();
      }
      child = {
        colId: -1,
        prefix: giantMode ? '' : (basePrefix === '' ? k : basePrefix + '.' + k),
        prefixLen: pLen,
        parent: node,
        key: k,
        children: null,
      };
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

function fillSegs(node, segs) {
  let n = 0;
  let cur = node;
  while (cur.parent !== null) {
    segs[n++] = cur.key;
    cur = cur.parent;
  }
  for (let i = 0, j = n - 1; i < j; i++, j--) {
    const t = segs[i];
    segs[i] = segs[j];
    segs[j] = t;
  }
  if (n > 1 && segs[0] === '') {
    let s = 1;
    while (s < n - 1 && segs[s] === '') s++;
    const newN = n - s;
    for (let i = 0; i < newN; i++) segs[i] = segs[i + s];
    return newN;
  }
  return n;
}

function compareNodes(nodeA, nodeB) {
  if (nodeA === nodeB) return 0;
  const lenA = fillSegs(nodeA, segsA);
  const lenB = fillSegs(nodeB, segsB);
  let ia = 0, oa = 0;
  let ib = 0, ob = 0;
  let sa = segsA[0];
  let sb = segsB[0];

  while (true) {
    if (oa === 0 && ob === 0 && sa === sb) {
      oa = sa.length;
      ob = sb.length;
    }

    let ca;
    if (oa < sa.length) {
      ca = sa.charCodeAt(oa++);
    } else if (ia + 1 < lenA) {
      ca = 46;
      ia++;
      sa = segsA[ia];
      oa = 0;
    } else {
      ca = -1;
    }

    let cb;
    if (ob < sb.length) {
      cb = sb.charCodeAt(ob++);
    } else if (ib + 1 < lenB) {
      cb = 46;
      ib++;
      sb = segsB[ib];
      ob = 0;
    } else {
      cb = -1;
    }

    if (ca !== cb) return ca < cb ? -1 : 1;
    if (ca === -1) return 0;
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

function emitHeaderStrings(sortedCols, numCols, writeStrChunk) {
  const parts = [];
  let acc = 0;
  for (let i = 0; i < numCols; i++) {
    if (i > 0) {
      parts.push(',');
      acc++;
    }
    const s = sortedCols[i];
    const formatted = NEED_QUOTE_RE.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
    if (formatted.length >= 65536) {
      if (acc > 0) {
        writeStrChunk(parts.join(''));
        parts.length = 0;
        acc = 0;
      }
      writeStrChunk(formatted);
    } else {
      parts.push(formatted);
      acc += formatted.length;
      if (acc >= 65536) {
        writeStrChunk(parts.join(''));
        parts.length = 0;
        acc = 0;
      }
    }
  }
  parts.push('\n');
  return parts.join('');
}

function emitHeaderNodes(uniqueNodes, numCols, writeStrChunk) {
  const parts = [];
  let acc = 0;

  function pushStr(s) {
    if (s.length >= 65536) {
      if (acc > 0) {
        writeStrChunk(parts.join(''));
        parts.length = 0;
        acc = 0;
      }
      writeStrChunk(s);
    } else if (s.length > 0) {
      parts.push(s);
      acc += s.length;
      if (acc >= 65536) {
        writeStrChunk(parts.join(''));
        parts.length = 0;
        acc = 0;
      }
    }
  }

  for (let i = 0; i < numCols; i++) {
    if (i > 0) pushStr(',');
    const len = fillSegs(uniqueNodes[i], segsA);
    let needsQuote = false;
    for (let j = 0; j < len; j++) {
      if (NEED_QUOTE_RE.test(segsA[j])) {
        needsQuote = true;
        break;
      }
    }
    if (needsQuote) pushStr('"');
    for (let j = 0; j < len; j++) {
      if (j > 0) pushStr('.');
      const seg = segsA[j];
      pushStr(needsQuote && seg.indexOf('"') !== -1 ? seg.replaceAll('"', '""') : seg);
    }
    if (needsQuote) pushStr('"');
  }
  parts.push('\n');
  return parts.join('');
}

function emitDense(nRows, numCols, rowStart, rowEnd, oldToNew, writeStrChunk, initHdr) {
  const rowBuf = new Array(numCols).fill('');
  const lines = initHdr.length > 0 ? [initHdr] : [];
  let approxChars = initHdr.length;
  if (approxChars >= 65536) {
    writeStrChunk(lines.join(''));
    lines.length = 0;
    approxChars = 0;
  }

  for (let r = 0; r < nRows; r++) {
    const rStart = rowStart[r];
    const rEnd = rowEnd[r];
    for (let i = rStart; i < rEnd; i++) {
      const v = cellVal[i];
      rowBuf[oldToNew[cellCol[i]]] = NEED_QUOTE_RE.test(v) ? '"' + v.replaceAll('"', '""') + '"' : v;
    }
    const line = rowBuf.join(',') + '\n';
    for (let i = rStart; i < rEnd; i++) {
      rowBuf[oldToNew[cellCol[i]]] = '';
    }
    if (line.length >= 65536) {
      if (approxChars > 0) {
        writeStrChunk(lines.join(''));
        lines.length = 0;
        approxChars = 0;
      }
      writeStrChunk(line);
    } else {
      lines.push(line);
      approxChars += line.length;
      if (approxChars >= 65536) {
        writeStrChunk(lines.join(''));
        lines.length = 0;
        approxChars = 0;
      }
    }
  }
  if (lines.length > 0) writeStrChunk(lines.join(''));
}

function sortLargeRow(tmpOrder, tmpNewCol, m, oldToNew) {
  const sub = tmpOrder.subarray(0, m);
  sub.sort((a, b) => (oldToNew[cellCol[a]] - oldToNew[cellCol[b]]) || (a - b));
  for (let i = 0; i < m; i++) tmpNewCol[i] = oldToNew[cellCol[tmpOrder[i]]];
}

function emitRows(nRows, numCols, rowStart, rowEnd, oldToNew, writeStrChunk, initHdr) {
  const lines = initHdr.length > 0 ? [initHdr] : [];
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
      const emptyLine = appendCommas('', numCols - 1) + '\n';
      if (emptyLine.length >= 65536) {
        if (approxChars > 0) {
          writeStrChunk(lines.join(''));
          lines.length = 0;
          approxChars = 0;
        }
        writeStrChunk(emptyLine);
      } else {
        lines.push(emptyLine);
        approxChars += emptyLine.length;
        if (approxChars >= 65536) {
          writeStrChunk(lines.join(''));
          lines.length = 0;
          approxChars = 0;
        }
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
      if (i + 1 < m && tmpNewCol[i + 1] === targetCol) continue;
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
    if (line.length >= 65536) {
      if (approxChars > 0) {
        writeStrChunk(lines.join(''));
        lines.length = 0;
        approxChars = 0;
      }
      writeStrChunk(line);
    } else {
      lines.push(line);
      approxChars += line.length;
      if (approxChars >= 65536) {
        writeStrChunk(lines.join(''));
        lines.length = 0;
        approxChars = 0;
      }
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
  colNodes = [];
  totalPrefixChars = 0;
  giantMode = false;

  const root = { colId: -1, prefix: '', prefixLen: 0, parent: null, key: '', children: Object.create(null) };
  const rowStart = new Int32Array(nRows);
  const rowEnd = new Int32Array(nRows);

  for (let r = 0; r < nRows; r++) {
    rowStart[r] = cellCount;
    walkObj(data[r], root);
    rowEnd[r] = cellCount;
  }

  const numProv = colNodes.length;
  if (numProv === 0) {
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
    colNodes = null;
    return;
  }

  let numCols;
  let oldToNew;
  let hdr;

  if (!giantMode) {
    numCols = colNames.length;
    const sortedCols = colNames.slice().sort();
    oldToNew = new Int32Array(numCols);
    for (let i = 0; i < numCols; i++) {
      oldToNew[colMap.get(sortedCols[i])] = i;
    }
    hdr = emitHeaderStrings(sortedCols, numCols, writeStrChunk);
  } else {
    const order = new Array(numProv);
    for (let i = 0; i < numProv; i++) order[i] = i;
    order.sort((a, b) => compareNodes(colNodes[a], colNodes[b]) || (a - b));
    oldToNew = new Int32Array(numProv);
    const uniqueNodes = [];
    numCols = 0;
    for (let i = 0; i < numProv; i++) {
      const provId = order[i];
      const node = colNodes[provId];
      if (i === 0 || compareNodes(uniqueNodes[numCols - 1], node) !== 0) {
        uniqueNodes.push(node);
        oldToNew[provId] = numCols;
        numCols++;
      } else {
        oldToNew[provId] = numCols - 1;
      }
    }
    hdr = emitHeaderNodes(uniqueNodes, numCols, writeStrChunk);
  }

  if (numCols <= 128 || cellCount * 4 >= nRows * numCols) {
    emitDense(nRows, numCols, rowStart, rowEnd, oldToNew, writeStrChunk, hdr);
  } else {
    emitRows(nRows, numCols, rowStart, rowEnd, oldToNew, writeStrChunk, hdr);
  }

  cellCol = null;
  cellVal = null;
  colMap = null;
  colNames = null;
  colNodes = null;
}

function flattenBuffer(buf) {
  const chunks = [];
  let totalLen = 0;
  flattenCore(buf.toString('utf8'), (s) => {
    chunks.push(s);
    totalLen += s.length;
  });
  if (totalLen > 100_000_000) {
    const bufs = new Array(chunks.length);
    for (let i = 0; i < chunks.length; i++) bufs[i] = Buffer.from(chunks[i], 'utf8');
    return Buffer.concat(bufs);
  }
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
