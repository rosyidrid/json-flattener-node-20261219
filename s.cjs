'use strict';
const fs = require('node:fs');

const CHUNK_SIZE = 65536;
const OUT_CAP = CHUNK_SIZE * 2;

const HEX = new Uint8Array(256);
for (let i = 0x30; i <= 0x39; i++) HEX[i] = i - 0x30;
for (let i = 0x61; i <= 0x66; i++) HEX[i] = i - 0x57;
for (let i = 0x41; i <= 0x46; i++) HEX[i] = i - 0x37;

function createNode(prefix) {
  return {
    colId: -1,
    prefix,
    htCap: 0,
    htCount: 0,
    htHash: null,
    htStart: null,
    htEnd: null,
    htChild: null,
  };
}

function initNodeTable(node) {
  node.htCap = 8;
  node.htHash = new Int32Array(8).fill(-1);
  node.htStart = new Int32Array(8);
  node.htEnd = new Int32Array(8);
  node.htChild = new Int32Array(8);
}

function rehashNode(node) {
  const oldCap = node.htCap;
  const newCap = oldCap * 2;
  const oldHash = node.htHash;
  const oldStart = node.htStart;
  const oldEnd = node.htEnd;
  const oldChild = node.htChild;

  const newHash = new Int32Array(newCap).fill(-1);
  const newStart = new Int32Array(newCap);
  const newEnd = new Int32Array(newCap);
  const newChild = new Int32Array(newCap);
  const mask = newCap - 1;

  for (let i = 0; i < oldCap; i++) {
    const h = oldHash[i];
    if (h !== -1) {
      let slot = h & mask;
      while (newHash[slot] !== -1) slot = (slot + 1) & mask;
      newHash[slot] = h;
      newStart[slot] = oldStart[i];
      newEnd[slot] = oldEnd[i];
      newChild[slot] = oldChild[i];
    }
  }

  node.htCap = newCap;
  node.htHash = newHash;
  node.htStart = newStart;
  node.htEnd = newEnd;
  node.htChild = newChild;
}

function writeUtf8CodePoint(cp, out, oPos) {
  if (cp <= 0x7ff) {
    out[oPos] = 0xc0 | (cp >> 6);
    out[oPos + 1] = 0x80 | (cp & 0x3f);
    return oPos + 2;
  }
  if (cp <= 0xffff) {
    out[oPos] = 0xe0 | (cp >> 12);
    out[oPos + 1] = 0x80 | ((cp >> 6) & 0x3f);
    out[oPos + 2] = 0x80 | (cp & 0x3f);
    return oPos + 3;
  }
  out[oPos] = 0xf0 | (cp >> 18);
  out[oPos + 1] = 0x80 | ((cp >> 12) & 0x3f);
  out[oPos + 2] = 0x80 | ((cp >> 6) & 0x3f);
  out[oPos + 3] = 0x80 | (cp & 0x3f);
  return oPos + 4;
}

function flattenCore(buf, writeChunk) {
  const len = buf.length;
  let pos = 0;

  while (pos < len) {
    const c = buf[pos];
    if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
    else break;
  }
  if (pos < len && buf[pos] === 0x5b) pos++;

  const colMap = new Map();
  const colNames = [];

  const nodes = [
    {
      colId: -1,
      prefix: '',
      htCap: 64,
      htCount: 0,
      htHash: new Int32Array(64).fill(-1),
      htStart: new Int32Array(64),
      htEnd: new Int32Array(64),
      htChild: new Int32Array(64),
    },
  ];

  // Key bytes buffer for decoded escaped keys (stored with ~offset in htStart)
  let keyBuf = Buffer.allocUnsafe(4096);
  let keyLen = 0;

  function pushKeyBytes(src, s, e) {
    const need = e - s;
    if (keyLen + need > keyBuf.length) {
      let newCap = keyBuf.length * 2;
      while (newCap < keyLen + need) newCap *= 2;
      const next = Buffer.allocUnsafe(newCap);
      keyBuf.copy(next, 0, 0, keyLen);
      keyBuf = next;
    }
    const off = keyLen;
    if (need > 0) src.copy(keyBuf, off, s, e);
    keyLen += need;
    return off;
  }

  function getChildBytes(parentId, src, kStart, kEnd, hash, fromKeyScratch) {
    const node = nodes[parentId];
    if (node.htCap === 0) initNodeTable(node);
    const kLen = kEnd - kStart;
    const mask = node.htCap - 1;
    let slot = hash & mask;
    const htHash = node.htHash;
    const htStart = node.htStart;
    const htEnd = node.htEnd;

    while (true) {
      const h = htHash[slot];
      if (h === -1) break;
      if (h === hash) {
        const s2 = htStart[slot];
        const e2 = htEnd[slot];
        if (s2 >= 0) {
          if (e2 - s2 === kLen) {
            let eq = true;
            for (let i = 0; i < kLen; i++) {
              if (buf[s2 + i] !== src[kStart + i]) {
                eq = false;
                break;
              }
            }
            if (eq) return node.htChild[slot];
          }
        } else {
          const ks = ~s2;
          if (e2 === kLen) {
            let eq = true;
            for (let i = 0; i < kLen; i++) {
              if (keyBuf[ks + i] !== src[kStart + i]) {
                eq = false;
                break;
              }
            }
            if (eq) return node.htChild[slot];
          }
        }
      }
      slot = (slot + 1) & mask;
    }

    const keyStr = src.toString('utf8', kStart, kEnd);
    const prefix = node.prefix === '' ? keyStr : node.prefix + '.' + keyStr;
    const childId = nodes.length;
    nodes.push(createNode(prefix));

    if ((node.htCount + 1) * 2 > node.htCap) {
      rehashNode(node);
    }
    const newMask = node.htCap - 1;
    let insSlot = hash & newMask;
    while (node.htHash[insSlot] !== -1) insSlot = (insSlot + 1) & newMask;
    node.htHash[insSlot] = hash;
    if (!fromKeyScratch) {
      node.htStart[insSlot] = kStart;
      node.htEnd[insSlot] = kEnd;
    } else {
      const kbOff = pushKeyBytes(src, kStart, kEnd);
      node.htStart[insSlot] = ~kbOff;
      node.htEnd[insSlot] = kLen;
    }
    node.htChild[insSlot] = childId;
    node.htCount++;

    return childId;
  }

  function getOrCreateColId(nodeId) {
    const node = nodes[nodeId];
    let cid = node.colId;
    if (cid !== -1) return cid;
    const name = node.prefix;
    const existing = colMap.get(name);
    if (existing !== undefined) {
      node.colId = existing;
      return existing;
    }
    cid = colNames.length;
    colMap.set(name, cid);
    colNames.push(name);
    node.colId = cid;
    return cid;
  }

  let extraBuf = Buffer.allocUnsafe(65536);
  let extraLen = 0;

  function ensureExtra(need) {
    if (extraLen + need <= extraBuf.length) return;
    let newCap = extraBuf.length * 2;
    while (newCap < extraLen + need) newCap *= 2;
    const next = Buffer.allocUnsafe(newCap);
    extraBuf.copy(next, 0, 0, extraLen);
    extraBuf = next;
  }

  let cellCap = 32768;
  let cellCount = 0;
  let cellColId = new Int32Array(cellCap);
  let cellStart = new Int32Array(cellCap);
  let cellEnd = new Int32Array(cellCap);
  let cellFlags = new Uint8Array(cellCap);

  function pushCell(colId, start, end, flags) {
    if (cellCount === cellCap) {
      const newCap = cellCap * 2;
      const nCol = new Int32Array(newCap);
      nCol.set(cellColId);
      cellColId = nCol;
      const nStart = new Int32Array(newCap);
      nStart.set(cellStart);
      cellStart = nStart;
      const nEnd = new Int32Array(newCap);
      nEnd.set(cellEnd);
      cellEnd = nEnd;
      const nFlags = new Uint8Array(newCap);
      nFlags.set(cellFlags);
      cellFlags = nFlags;
      cellCap = newCap;
    }
    cellColId[cellCount] = colId;
    cellStart[cellCount] = start;
    cellEnd[cellCount] = end;
    cellFlags[cellCount] = flags;
    cellCount++;
  }

  let rowCap = 4096;
  let rowCount = 0;
  let rowCellStart = new Int32Array(rowCap);
  let rowCellEnd = new Int32Array(rowCap);

  function pushRow(startIdx, endIdx) {
    if (rowCount === rowCap) {
      const newCap = rowCap * 2;
      const nStart = new Int32Array(newCap);
      nStart.set(rowCellStart);
      rowCellStart = nStart;
      const nEnd = new Int32Array(newCap);
      nEnd.set(rowCellEnd);
      rowCellEnd = nEnd;
      rowCap = newCap;
    }
    rowCellStart[rowCount] = startIdx;
    rowCellEnd[rowCount] = endIdx;
    rowCount++;
  }

  let decStart = 0;
  let decEnd = 0;
  let decFlags = 0;
  let decHash = 0;

  function decodeStringToExtra(sStart, firstEsc, initFlags, initHash, computeHash) {
    let p = firstEsc;
    while (p < len) {
      const b = buf[p];
      if (b === 0x22) break;
      if (b === 0x5c) p += 2;
      else p++;
    }
    const sEnd = p;
    pos = sEnd + 1;

    ensureExtra(sEnd - sStart);
    const eStart = extraLen;
    let ePos = eStart;
    if (firstEsc > sStart) {
      buf.copy(extraBuf, ePos, sStart, firstEsc);
      ePos += firstEsc - sStart;
    }
    let needsQuote = initFlags;
    let h = initHash;

    let i = firstEsc;
    while (i < sEnd) {
      const b = buf[i];
      if (b !== 0x5c) {
        if (b === 0x2c || b === 0x0a || b === 0x0d) needsQuote |= 1;
        if (computeHash) h = Math.imul(h ^ b, 0x01000193);
        extraBuf[ePos++] = b;
        i++;
      } else {
        i++;
        const esc = buf[i++];
        if (esc === 0x75) {
          let cp = (HEX[buf[i]] << 12) | (HEX[buf[i + 1]] << 8) | (HEX[buf[i + 2]] << 4) | HEX[buf[i + 3]];
          i += 4;
          if (cp <= 0x7f) {
            if (cp === 0x22) needsQuote |= 5;
            else if (cp === 0x2c || cp === 0x0a || cp === 0x0d) needsQuote |= 1;
            if (computeHash) h = Math.imul(h ^ cp, 0x01000193);
            extraBuf[ePos++] = cp;
          } else {
            if (cp >= 0xd800 && cp <= 0xdbff && i + 5 < sEnd && buf[i] === 0x5c && buf[i + 1] === 0x75) {
              const low = (HEX[buf[i + 2]] << 12) | (HEX[buf[i + 3]] << 8) | (HEX[buf[i + 4]] << 4) | HEX[buf[i + 5]];
              if (low >= 0xdc00 && low <= 0xdfff) {
                cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
                i += 6;
              }
            }
            const nextPos = writeUtf8CodePoint(cp, extraBuf, ePos);
            if (computeHash) {
              for (let k = ePos; k < nextPos; k++) h = Math.imul(h ^ extraBuf[k], 0x01000193);
            }
            ePos = nextPos;
          }
        } else {
          let outByte;
          if (esc === 0x22) {
            outByte = 0x22;
            needsQuote |= 5;
          } else if (esc === 0x5c) {
            outByte = 0x5c;
          } else if (esc === 0x2f) {
            outByte = 0x2f;
          } else if (esc === 0x62) {
            outByte = 0x08;
          } else if (esc === 0x66) {
            outByte = 0x0c;
          } else if (esc === 0x6e) {
            outByte = 0x0a;
            needsQuote |= 1;
          } else if (esc === 0x72) {
            outByte = 0x0d;
            needsQuote |= 1;
          } else {
            outByte = 0x09;
          }
          if (computeHash) h = Math.imul(h ^ outByte, 0x01000193);
          extraBuf[ePos++] = outByte;
        }
      }
    }

    extraLen = ePos;
    decStart = eStart;
    decEnd = ePos;
    decFlags = needsQuote;
    decHash = h & 0x7fffffff;
  }

  function scanObject(nodeId) {
    let p = pos + 1; // '{'
    while (p < len) {
      const c = buf[p];
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) p++;
      else break;
    }
    if (buf[p] === 0x7d) {
      pos = p + 1;
      return;
    }

    while (true) {
      while (p < len) {
        const c = buf[p];
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) p++;
        else break;
      }
      p++; // '"'
      const kStart = p;
      let hash = 0x811c9dc5 | 0;
      let hasEscape = false;
      while (p < len) {
        const b = buf[p];
        if (b === 0x22) break;
        if (b === 0x5c) {
          hasEscape = true;
          break;
        }
        hash = Math.imul(hash ^ b, 0x01000193);
        p++;
      }

      let childNodeId;
      if (!hasEscape) {
        const kEnd = p;
        p++;
        childNodeId = getChildBytes(nodeId, buf, kStart, kEnd, hash & 0x7fffffff, false);
      } else {
        decodeStringToExtra(kStart, p, 0, hash, true);
        p = pos;
        extraLen = decStart;
        childNodeId = getChildBytes(nodeId, extraBuf, decStart, decEnd, decHash, true);
      }

      while (p < len) {
        const c = buf[p];
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) p++;
        else break;
      }
      p++; // ':'
      while (p < len) {
        const c = buf[p];
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) p++;
        else break;
      }

      const vChar = buf[p];
      if (vChar === 0x7b) {
        pos = p;
        scanObject(childNodeId);
        p = pos;
      } else if (vChar === 0x22) {
        const cid = getOrCreateColId(childNodeId);
        p++;
        const sStart = p;
        let needsQuote = 0;
        let sEscape = false;
        while (p < len) {
          const b = buf[p];
          if (b === 0x22) break;
          if (b === 0x5c) {
            sEscape = true;
            break;
          }
          if (b === 0x2c || b === 0x0a || b === 0x0d) needsQuote = 1;
          p++;
        }
        if (!sEscape) {
          const sEnd = p;
          p++;
          pushCell(cid, sStart, sEnd, needsQuote);
        } else {
          decodeStringToExtra(sStart, p, needsQuote, 0, false);
          p = pos;
          pushCell(cid, decStart, decEnd, decFlags | 2);
        }
      } else if (vChar === 0x5b) {
        const cid = getOrCreateColId(childNodeId);
        const aStart = p;
        let depth = 0;
        let inStr = false;
        let needsQuote = 0;
        let compacting = false;
        let eStart = 0;
        let ePos = 0;

        while (p < len) {
          const b = buf[p];
          if (inStr) {
            if (b === 0x5c) {
              if (compacting) {
                if (ePos + 2 > extraBuf.length) {
                  extraLen = ePos;
                  ensureExtra(4096);
                }
                extraBuf[ePos++] = b;
                extraBuf[ePos++] = buf[p + 1];
              }
              p += 2;
              continue;
            }
            if (b === 0x22) {
              inStr = false;
              needsQuote |= 5;
            } else if (b === 0x2c) {
              needsQuote |= 1;
            }
            if (compacting) {
              if (ePos + 1 > extraBuf.length) {
                extraLen = ePos;
                ensureExtra(4096);
              }
              extraBuf[ePos++] = b;
            }
            p++;
          } else {
            if (b === 0x22) {
              inStr = true;
              needsQuote |= 5;
              if (compacting) {
                if (ePos + 1 > extraBuf.length) {
                  extraLen = ePos;
                  ensureExtra(4096);
                }
                extraBuf[ePos++] = b;
              }
              p++;
            } else if (b === 0x5b) {
              depth++;
              if (compacting) {
                if (ePos + 1 > extraBuf.length) {
                  extraLen = ePos;
                  ensureExtra(4096);
                }
                extraBuf[ePos++] = b;
              }
              p++;
            } else if (b === 0x5d) {
              depth--;
              if (compacting) {
                if (ePos + 1 > extraBuf.length) {
                  extraLen = ePos;
                  ensureExtra(4096);
                }
                extraBuf[ePos++] = b;
              }
              p++;
              if (depth === 0) break;
            } else if (b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) {
              if (!compacting) {
                compacting = true;
                const cleanLen = p - aStart;
                ensureExtra(cleanLen + 4096);
                eStart = extraLen;
                if (cleanLen > 0) {
                  buf.copy(extraBuf, eStart, aStart, p);
                }
                ePos = eStart + cleanLen;
              }
              p++;
            } else {
              if (b === 0x2c) needsQuote |= 1;
              if (compacting) {
                if (ePos + 1 > extraBuf.length) {
                  extraLen = ePos;
                  ensureExtra(4096);
                }
                extraBuf[ePos++] = b;
              }
              p++;
            }
          }
        }
        if (!compacting) {
          pushCell(cid, aStart, p, needsQuote);
        } else {
          extraLen = ePos;
          pushCell(cid, eStart, ePos, needsQuote | 2);
        }
      } else if (vChar === 0x6e) {
        const cid = getOrCreateColId(childNodeId);
        pushCell(cid, 0, 0, 0);
        p += 4;
      } else if (vChar === 0x74) {
        const cid = getOrCreateColId(childNodeId);
        pushCell(cid, p, p + 4, 0);
        p += 4;
      } else if (vChar === 0x66) {
        const cid = getOrCreateColId(childNodeId);
        pushCell(cid, p, p + 5, 0);
        p += 5;
      } else {
        const cid = getOrCreateColId(childNodeId);
        const nStart = p;
        p++;
        while (p < len) {
          const b = buf[p];
          if (b === 0x2c || b === 0x7d || b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) break;
          p++;
        }
        pushCell(cid, nStart, p, 0);
      }

      while (p < len) {
        const c = buf[p];
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) p++;
        else break;
      }
      if (buf[p] === 0x2c) {
        p++;
      } else {
        pos = p + 1;
        break;
      }
    }
  }

  while (pos < len) {
    while (pos < len) {
      const c = buf[pos];
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
      else break;
    }
    if (pos >= len || buf[pos] === 0x5d) break;
    if (buf[pos] === 0x2c) {
      pos++;
      continue;
    }
    const rStart = cellCount;
    scanObject(0);
    pushRow(rStart, cellCount);
  }

  const numCols = colNames.length;
  let out = Buffer.allocUnsafe(OUT_CAP);
  let outPos = 0;

  function flushOut() {
    if (outPos > 0) {
      writeChunk(out, outPos);
      outPos = 0;
    }
  }

  function ensureOut(need) {
    if (outPos + need <= out.length) return;
    flushOut();
    if (need > out.length) {
      let newCap = out.length * 2;
      while (newCap < need) newCap *= 2;
      out = Buffer.allocUnsafe(newCap);
    }
  }

  if (numCols === 0) {
    let rem = 1 + rowCount;
    while (rem > 0) {
      const take = rem > CHUNK_SIZE ? CHUNK_SIZE : rem;
      out.fill(0x0a, 0, take);
      writeChunk(out, take);
      rem -= take;
    }
    return;
  }

  const sortedIds = new Int32Array(numCols);
  for (let i = 0; i < numCols; i++) sortedIds[i] = i;
  sortedIds.sort((a, b) => (colNames[a] < colNames[b] ? -1 : colNames[a] > colNames[b] ? 1 : 0));

  const oldToNew = new Int32Array(numCols);
  for (let i = 0; i < numCols; i++) oldToNew[sortedIds[i]] = i;

  function writeQuotedBytes(src, s, e) {
    const rawLen = e - s;
    ensureOut(rawLen * 2 + 2);
    out[outPos++] = 0x22;
    if (rawLen <= 48) {
      for (let i = s; i < e; i++) {
        const b = src[i];
        out[outPos++] = b;
        if (b === 0x22) out[outPos++] = 0x22;
      }
    } else {
      let last = s;
      for (let i = s; i < e; i++) {
        if (src[i] === 0x22) {
          if (i > last) {
            src.copy(out, outPos, last, i);
            outPos += i - last;
          }
          out[outPos++] = 0x22;
          out[outPos++] = 0x22;
          last = i + 1;
        }
      }
      if (e > last) {
        src.copy(out, outPos, last, e);
        outPos += e - last;
      }
    }
    out[outPos++] = 0x22;
  }

  function writeCommas(n) {
    let rem = n;
    while (rem > 0) {
      if (outPos === out.length) flushOut();
      const avail = out.length - outPos;
      const take = rem <= avail ? rem : avail;
      if (take <= 16) {
        for (let k = 0; k < take; k++) out[outPos++] = 0x2c;
      } else {
        out.fill(0x2c, outPos, outPos + take);
        outPos += take;
      }
      rem -= take;
    }
  }

  for (let i = 0; i < numCols; i++) {
    if (i > 0) {
      ensureOut(1);
      out[outPos++] = 0x2c;
    }
    let name = colNames[sortedIds[i]];
    if (name.indexOf(',') !== -1 || name.indexOf('"') !== -1 || name.indexOf('\n') !== -1 || name.indexOf('\r') !== -1) {
      name = '"' + name.replaceAll('"', '""') + '"';
    }
    const byteLen = Buffer.byteLength(name, 'utf8');
    ensureOut(byteLen);
    outPos += out.write(name, outPos, 'utf8');
    if (outPos >= CHUNK_SIZE) flushOut();
  }
  ensureOut(1);
  out[outPos++] = 0x0a;

  let tmpOrder = new Int32Array(256);
  let tmpNewCol = new Int32Array(256);

  for (let r = 0; r < rowCount; r++) {
    const rStart = rowCellStart[r];
    const rEnd = rowCellEnd[r];
    const m = rEnd - rStart;

    if (m === 0) {
      writeCommas(numCols - 1);
      ensureOut(1);
      out[outPos++] = 0x0a;
      if (outPos >= CHUNK_SIZE) flushOut();
      continue;
    }

    if (m > tmpOrder.length) {
      const nextCap = Math.max(m, tmpOrder.length * 2);
      tmpOrder = new Int32Array(nextCap);
      tmpNewCol = new Int32Array(nextCap);
    }
    for (let i = 0; i < m; i++) {
      const idx = rStart + i;
      tmpOrder[i] = idx;
      tmpNewCol[i] = oldToNew[cellColId[idx]];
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
      const sub = tmpOrder.subarray(0, m);
      sub.sort((a, b) => oldToNew[cellColId[a]] - oldToNew[cellColId[b]] || a - b);
      for (let i = 0; i < m; i++) tmpNewCol[i] = oldToNew[cellColId[tmpOrder[i]]];
    }

    let curCol = 0;
    for (let i = 0; i < m; i++) {
      const targetCol = tmpNewCol[i];
      if (i + 1 < m && tmpNewCol[i + 1] === targetCol) continue;
      const idx = tmpOrder[i];
      const commas = targetCol - curCol;
      if (commas === 1) {
        if (outPos === out.length) flushOut();
        out[outPos++] = 0x2c;
      } else if (commas > 1) {
        if (outPos + commas <= out.length && commas <= 16) {
          for (let k = 0; k < commas; k++) out[outPos++] = 0x2c;
        } else {
          writeCommas(commas);
        }
      }
      curCol = targetCol;

      const s = cellStart[idx];
      const e = cellEnd[idx];
      const cLen = e - s;
      if (cLen > 0) {
        const flags = cellFlags[idx];
        const src = (flags & 2) !== 0 ? extraBuf : buf;
        if ((flags & 4) !== 0) {
          writeQuotedBytes(src, s, e);
        } else if ((flags & 1) !== 0) {
          if (outPos + cLen + 2 > out.length) ensureOut(cLen + 2);
          out[outPos++] = 0x22;
          if (cLen <= 32) {
            for (let k = s; k < e; k++) out[outPos++] = src[k];
          } else {
            src.copy(out, outPos, s, e);
            outPos += cLen;
          }
          out[outPos++] = 0x22;
        } else {
          if (outPos + cLen > out.length) ensureOut(cLen);
          if (cLen <= 32) {
            for (let k = s; k < e; k++) out[outPos++] = src[k];
          } else {
            src.copy(out, outPos, s, e);
            outPos += cLen;
          }
        }
      }
    }

    const trailingCommas = numCols - 1 - curCol;
    if (trailingCommas > 0) {
      if (outPos + trailingCommas <= out.length && trailingCommas <= 16) {
        for (let k = 0; k < trailingCommas; k++) out[outPos++] = 0x2c;
      } else {
        writeCommas(trailingCommas);
      }
    }
    if (outPos === out.length) flushOut();
    out[outPos++] = 0x0a;
    if (outPos >= CHUNK_SIZE) flushOut();
  }

  flushOut();
}

function flattenToFd(buf, fd) {
  flattenCore(buf, (chunk, len) => {
    fs.writeSync(fd, chunk, 0, len);
  });
}

function flattenBuffer(buf) {
  const chunks = [];
  flattenCore(buf, (chunk, len) => {
    chunks.push(Buffer.from(chunk.subarray(0, len)));
  });
  return chunks.length === 1 ? chunks[0] : chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

function runLarge(buf, outPath) {
  const fd = fs.openSync(outPath, 'w');
  try {
    flattenToFd(buf, fd);
  } finally {
    fs.closeSync(fd);
  }
}

runLarge.flattenToFd = flattenToFd;
runLarge.flattenBuffer = flattenBuffer;
module.exports = runLarge;
