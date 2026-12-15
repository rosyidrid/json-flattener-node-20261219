import fs from 'node:fs';
import path from 'node:path';

// Fast single-pass byte-level JSON-to-Dotted-CSV flattener for Node 22.
export function flattenBuffer(buf: Buffer): Buffer {
  const len = buf.length;
  let pos = 0;

  // Skip leading whitespace
  while (pos < len) {
    const c = buf[pos];
    if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
    else break;
  }

  // Expect '['
  if (pos < len && buf[pos] === 0x5b) pos++;

  // Column registry (prototype-safe Map)
  const colMap = new Map<string, number>();
  const colNames: string[] = [];

  // Node cache for fast key-path resolution without string allocation.
  // Each node represents a path prefix (node 0 = root "").
  // For unescaped keys, we use a per-node open-addressed hash table keyed by (hash, keyLen, keyBytes in buf).
  interface TrieNode {
    colId: number; // -1 if not yet assigned as a leaf column
    prefix: string; // full dotted path up to this node
    // Open-addressed hash table for unescaped child keys
    htCap: number;
    htCount: number;
    htHash: Int32Array;
    htStart: Int32Array;
    htEnd: Int32Array;
    htChild: Int32Array;
    // Fallback Map for escaped keys
    escMap: Map<string, number> | null;
  }

  const nodes: TrieNode[] = [
    {
      colId: -1,
      prefix: '',
      htCap: 64,
      htCount: 0,
      htHash: new Int32Array(64).fill(-1),
      htStart: new Int32Array(64),
      htEnd: new Int32Array(64),
      htChild: new Int32Array(64),
      escMap: null,
    },
  ];

  function createNode(prefix: string): number {
    const id = nodes.length;
    nodes.push({
      colId: -1,
      prefix,
      htCap: 8,
      htCount: 0,
      htHash: new Int32Array(8).fill(-1),
      htStart: new Int32Array(8),
      htEnd: new Int32Array(8),
      htChild: new Int32Array(8),
      escMap: null,
    });
    return id;
  }

  function getOrCreateColId(nodeId: number): number {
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

  function rehashNode(node: TrieNode): void {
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

  function getChildUnescaped(parentId: number, kStart: number, kEnd: number, hash: number): number {
    const node = nodes[parentId];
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
        if (e2 - s2 === kLen) {
          let eq = true;
          for (let i = 0; i < kLen; i++) {
            if (buf[s2 + i] !== buf[kStart + i]) {
              eq = false;
              break;
            }
          }
          if (eq) return node.htChild[slot];
        }
      }
      slot = (slot + 1) & mask;
    }

    // Miss: decode key string and insert
    const keyStr = buf.toString('utf8', kStart, kEnd);
    const prefix = node.prefix === '' ? keyStr : `${node.prefix}.${keyStr}`;
    const childId = createNode(prefix);

    if ((node.htCount + 1) * 2 > node.htCap) {
      rehashNode(node);
    }
    const newMask = node.htCap - 1;
    let insSlot = hash & newMask;
    while (node.htHash[insSlot] !== -1) insSlot = (insSlot + 1) & newMask;
    node.htHash[insSlot] = hash;
    node.htStart[insSlot] = kStart;
    node.htEnd[insSlot] = kEnd;
    node.htChild[insSlot] = childId;
    node.htCount++;

    return childId;
  }

  function getChildEscaped(parentId: number, keyStr: string): number {
    const node = nodes[parentId];
    if (node.escMap === null) node.escMap = new Map<string, number>();
    let childId = node.escMap.get(keyStr);
    if (childId !== undefined) return childId;
    const prefix = node.prefix === '' ? keyStr : `${node.prefix}.${keyStr}`;
    childId = createNode(prefix);
    node.escMap.set(keyStr, childId);
    return childId;
  }

  // Extra buffer for decoded/compacted strings & arrays
  let extraBuf = Buffer.allocUnsafe(65536);
  let extraLen = 0;

  function ensureExtra(need: number): void {
    if (extraLen + need <= extraBuf.length) return;
    let newCap = extraBuf.length * 2;
    while (newCap < extraLen + need) newCap *= 2;
    const next = Buffer.allocUnsafe(newCap);
    extraBuf.copy(next, 0, 0, extraLen);
    extraBuf = next;
  }

  // Flat cell storage
  let cellCap = 32768;
  let cellCount = 0;
  let cellColId = new Int32Array(cellCap);
  let cellStart = new Int32Array(cellCap);
  let cellEnd = new Int32Array(cellCap);
  // flags: bit 0 = needsQuote, bit 1 = fromExtraBuf, bit 2 = hasDoubleQuote
  let cellFlags = new Uint8Array(cellCap);

  function pushCell(colId: number, start: number, end: number, flags: number): void {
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

  // Row storage
  let rowCap = 4096;
  let rowCount = 0;
  let rowCellStart = new Int32Array(rowCap);
  let rowCellEnd = new Int32Array(rowCap);

  function pushRow(startIdx: number, endIdx: number): void {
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

  function hexVal(b: number): number {
    if (b >= 0x30 && b <= 0x39) return b - 0x30;
    if (b >= 0x61 && b <= 0x66) return b - 0x57;
    if (b >= 0x41 && b <= 0x46) return b - 0x37;
    return 0;
  }

  function parseHex4(p: number): number {
    return (hexVal(buf[p]) << 12) | (hexVal(buf[p + 1]) << 8) | (hexVal(buf[p + 2]) << 4) | hexVal(buf[p + 3]);
  }

  function writeUtf8CodePoint(cp: number, out: Buffer, oPos: number): number {
    if (cp <= 0x7f) {
      out[oPos] = cp;
      return oPos + 1;
    }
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

  // Decode escaped JSON string starting at kStart (after opening '"') up to closing '"'.
  // Advances `pos` past closing '"'. Writes UTF-8 to extraBuf and returns [eStart, eEnd, needsQuote].
  function decodeStringToExtra(sStart: number): [number, number, number] {
    // Upper bound on decoded length is (end - sStart), but we can scan first or grow as needed.
    // Let's scan to closing quote first to know max length!
    let p = sStart;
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
    let needsQuote = 0;

    let i = sStart;
    while (i < sEnd) {
      const b = buf[i];
      if (b !== 0x5c) {
        if (b === 0x2c || b === 0x0a || b === 0x0d) needsQuote |= 1;
        extraBuf[ePos++] = b;
        i++;
      } else {
        i++; // skip '\'
        const esc = buf[i++];
        if (esc === 0x22) {
          extraBuf[ePos++] = 0x22;
          needsQuote |= 5;
        } else if (esc === 0x5c) {
          extraBuf[ePos++] = 0x5c;
        } else if (esc === 0x2f) {
          extraBuf[ePos++] = 0x2f;
        } else if (esc === 0x62) {
          extraBuf[ePos++] = 0x08;
        } else if (esc === 0x66) {
          extraBuf[ePos++] = 0x0c;
        } else if (esc === 0x6e) {
          extraBuf[ePos++] = 0x0a;
          needsQuote |= 1;
        } else if (esc === 0x72) {
          extraBuf[ePos++] = 0x0d;
          needsQuote |= 1;
        } else if (esc === 0x74) {
          extraBuf[ePos++] = 0x09;
        } else if (esc === 0x75) {
          let cp = parseHex4(i);
          i += 4;
          if (cp >= 0xd800 && cp <= 0xdbff && i + 5 < sEnd && buf[i] === 0x5c && buf[i + 1] === 0x75) {
            const low = parseHex4(i + 2);
            if (low >= 0xdc00 && low <= 0xdfff) {
              cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
              i += 6;
            }
          }
          if (cp === 0x22) needsQuote |= 5;
          else if (cp === 0x2c || cp === 0x0a || cp === 0x0d) needsQuote |= 1;
          ePos = writeUtf8CodePoint(cp, extraBuf, ePos);
        }
      }
    }

    extraLen = ePos;
    return [eStart, ePos, needsQuote];
  }

  function scanObject(nodeId: number): void {
    // buf[pos] is '{', advance past '{'
    pos++;
    // Skip whitespace
    while (pos < len) {
      const c = buf[pos];
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
      else break;
    }
    if (buf[pos] === 0x7d) {
      // Empty object {}
      pos++;
      return;
    }

    while (true) {
      // Skip whitespace before key
      while (pos < len) {
        const c = buf[pos];
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
        else break;
      }
      // Expect '"'
      pos++; // skip '"'
      const kStart = pos;
      let hash = 0x811c9dc5 | 0;
      let hasEscape = false;
      while (pos < len) {
        const b = buf[pos];
        if (b === 0x22) break;
        if (b === 0x5c) {
          hasEscape = true;
          break;
        }
        hash = Math.imul(hash ^ b, 0x01000193);
        pos++;
      }

      let childNodeId: number;
      if (!hasEscape) {
        const kEnd = pos;
        pos++; // skip closing '"'
        childNodeId = getChildUnescaped(nodeId, kStart, kEnd, hash & 0x7fffffff);
      } else {
        const [eStart, eEnd] = decodeStringToExtra(kStart);
        const keyStr = extraBuf.toString('utf8', eStart, eEnd);
        extraLen = eStart; // reclaim extraBuf space since keyStr is stored in node
        childNodeId = getChildEscaped(nodeId, keyStr);
      }

      // Skip whitespace before ':'
      while (pos < len) {
        const c = buf[pos];
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
        else break;
      }
      pos++; // skip ':'

      // Skip whitespace before value
      while (pos < len) {
        const c = buf[pos];
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
        else break;
      }

      const vChar = buf[pos];
      if (vChar === 0x7b) {
        // Nested object '{'
        scanObject(childNodeId);
      } else if (vChar === 0x22) {
        // String '"'
        const cid = getOrCreateColId(childNodeId);
        pos++; // skip '"'
        const sStart = pos;
        let needsQuote = 0;
        let sEscape = false;
        while (pos < len) {
          const b = buf[pos];
          if (b === 0x22) break;
          if (b === 0x5c) {
            sEscape = true;
            break;
          }
          if (b === 0x2c || b === 0x0a || b === 0x0d) needsQuote = 1;
          pos++;
        }
        if (!sEscape) {
          const sEnd = pos;
          pos++; // skip '"'
          pushCell(cid, sStart, sEnd, needsQuote);
        } else {
          const [eStart, eEnd, nq] = decodeStringToExtra(sStart);
          pushCell(cid, eStart, eEnd, nq | 2);
        }
      } else if (vChar === 0x5b) {
        // Array '['
        const cid = getOrCreateColId(childNodeId);
        const aStart = pos;
        let depth = 0;
        let inStr = false;
        let hasOuterWs = false;
        let needsQuote = 0;

        while (pos < len) {
          const b = buf[pos];
          if (inStr) {
            if (b === 0x5c) {
              pos += 2;
              continue;
            }
            if (b === 0x22) {
              inStr = false;
              needsQuote |= 5;
            } else if (b === 0x2c) {
              needsQuote |= 1;
            }
            pos++;
          } else {
            if (b === 0x22) {
              inStr = true;
              needsQuote |= 5;
              pos++;
            } else if (b === 0x5b) {
              depth++;
              pos++;
            } else if (b === 0x5d) {
              depth--;
              pos++;
              if (depth === 0) break;
            } else if (b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) {
              hasOuterWs = true;
              pos++;
            } else {
              if (b === 0x2c) needsQuote |= 1;
              pos++;
            }
          }
        }
        const aEnd = pos;
        if (!hasOuterWs) {
          pushCell(cid, aStart, aEnd, needsQuote);
        } else {
          // Strip outer whitespace into extraBuf
          ensureExtra(aEnd - aStart);
          const eStart = extraLen;
          let ePos = eStart;
          let p = aStart;
          let str = false;
          while (p < aEnd) {
            const b = buf[p];
            if (str) {
              if (b === 0x5c) {
                extraBuf[ePos++] = b;
                extraBuf[ePos++] = buf[p + 1];
                p += 2;
                continue;
              }
              if (b === 0x22) str = false;
              extraBuf[ePos++] = b;
              p++;
            } else {
              if (b === 0x22) {
                str = true;
                extraBuf[ePos++] = b;
              } else if (b !== 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09) {
                extraBuf[ePos++] = b;
              }
              p++;
            }
          }
          extraLen = ePos;
          pushCell(cid, eStart, ePos, needsQuote | 2);
        }
      } else if (vChar === 0x6e) {
        // null
        getOrCreateColId(childNodeId);
        pos += 4;
      } else if (vChar === 0x74) {
        // true
        const cid = getOrCreateColId(childNodeId);
        pushCell(cid, pos, pos + 4, 0);
        pos += 4;
      } else if (vChar === 0x66) {
        // false
        const cid = getOrCreateColId(childNodeId);
        pushCell(cid, pos, pos + 5, 0);
        pos += 5;
      } else {
        // number
        const cid = getOrCreateColId(childNodeId);
        const nStart = pos;
        pos++;
        while (pos < len) {
          const b = buf[pos];
          if (b === 0x2c || b === 0x7d || b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) break;
          pos++;
        }
        pushCell(cid, nStart, pos, 0);
      }

      // Skip whitespace after value
      while (pos < len) {
        const c = buf[pos];
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
        else break;
      }
      if (buf[pos] === 0x2c) {
        pos++;
      } else {
        // '}'
        pos++;
        break;
      }
    }
  }

  // Scan top-level array of row objects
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
    // Row object '{'
    const rStart = cellCount;
    scanObject(0);
    pushRow(rStart, cellCount);
  }

  const numCols = colNames.length;
  if (numCols === 0) {
    return Buffer.alloc(1 + rowCount, 0x0a);
  }

  // Sort column IDs by UTF-16 code unit order (default JS string sort)
  const sortedIds = new Int32Array(numCols);
  for (let i = 0; i < numCols; i++) sortedIds[i] = i;
  sortedIds.sort((a, b) => (colNames[a] < colNames[b] ? -1 : colNames[a] > colNames[b] ? 1 : 0));

  const oldToNew = new Int32Array(numCols);
  for (let i = 0; i < numCols; i++) oldToNew[sortedIds[i]] = i;

  // Output buffer (growable)
  let out = Buffer.allocUnsafe(Math.max(65536, len * 2));
  let outPos = 0;

  function ensureOut(need: number): void {
    if (outPos + need <= out.length) return;
    let newCap = out.length * 2;
    while (newCap < outPos + need) newCap *= 2;
    const next = Buffer.allocUnsafe(newCap);
    out.copy(next, 0, 0, outPos);
    out = next;
  }

  function writeQuotedBytes(src: Buffer, s: number, e: number): void {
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

  // Write header
  for (let i = 0; i < numCols; i++) {
    if (i > 0) {
      ensureOut(1);
      out[outPos++] = 0x2c;
    }
    let name = colNames[sortedIds[i]];
    if (name.includes(',') || name.includes('"') || name.includes('\n') || name.includes('\r')) {
      name = `"${name.replace(/"/g, '""')}"`;
    }
    const byteLen = Buffer.byteLength(name, 'utf8');
    ensureOut(byteLen);
    outPos += out.write(name, outPos, 'utf8');
  }
  ensureOut(1);
  out[outPos++] = 0x0a;

  // Reusable per-row sorted cell indices
  let tmpOrder = new Int32Array(256);
  let tmpNewCol = new Int32Array(256);

  // Write rows
  for (let r = 0; r < rowCount; r++) {
    const rStart = rowCellStart[r];
    const rEnd = rowCellEnd[r];
    const m = rEnd - rStart;

    if (m === 0) {
      ensureOut(numCols);
      if (numCols - 1 <= 16) {
        for (let k = 1; k < numCols; k++) out[outPos++] = 0x2c;
      } else {
        out.fill(0x2c, outPos, outPos + numCols - 1);
        outPos += numCols - 1;
      }
      out[outPos++] = 0x0a;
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

    // Insertion sort by newColId (m is typically small; if large, fallback to sort)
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
      sub.sort((a, b) => oldToNew[cellColId[a]] - oldToNew[cellColId[b]]);
      for (let i = 0; i < m; i++) tmpNewCol[i] = oldToNew[cellColId[tmpOrder[i]]];
    }

    let curCol = 0;
    for (let i = 0; i < m; i++) {
      const idx = tmpOrder[i];
      const targetCol = tmpNewCol[i];
      const commas = targetCol - curCol;
      if (commas > 0) {
        ensureOut(commas);
        if (commas === 1) {
          out[outPos++] = 0x2c;
        } else if (commas <= 16) {
          for (let k = 0; k < commas; k++) out[outPos++] = 0x2c;
        } else {
          out.fill(0x2c, outPos, outPos + commas);
          outPos += commas;
        }
      }
      curCol = targetCol;

      const s = cellStart[idx];
      const e = cellEnd[idx];
      const flags = cellFlags[idx];
      const src = (flags & 2) !== 0 ? extraBuf : buf;
      if ((flags & 4) !== 0) {
        writeQuotedBytes(src, s, e);
      } else if ((flags & 1) !== 0) {
        const cLen = e - s;
        ensureOut(cLen + 2);
        out[outPos++] = 0x22;
        if (cLen <= 32) {
          for (let k = s; k < e; k++) out[outPos++] = src[k];
        } else {
          src.copy(out, outPos, s, e);
          outPos += cLen;
        }
        out[outPos++] = 0x22;
      } else {
        const cLen = e - s;
        ensureOut(cLen);
        if (cLen <= 32) {
          for (let k = s; k < e; k++) out[outPos++] = src[k];
        } else {
          src.copy(out, outPos, s, e);
          outPos += cLen;
        }
      }
    }

    const trailingCommas = numCols - 1 - curCol;
    ensureOut(trailingCommas + 1);
    if (trailingCommas > 0) {
      if (trailingCommas <= 16) {
        for (let k = 0; k < trailingCommas; k++) out[outPos++] = 0x2c;
      } else {
        out.fill(0x2c, outPos, outPos + trailingCommas);
        outPos += trailingCommas;
      }
    }
    out[outPos++] = 0x0a;
  }

  return out.subarray(0, outPos);
}

if (process.env.MAKEFUN_LIB_ONLY !== '1') {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const files = fs.readdirSync(inputDir);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f.endsWith('.in')) {
      const inBuf = fs.readFileSync(path.join(inputDir, f));
      const outBuf = flattenBuffer(inBuf);
      fs.writeFileSync(path.join(outputDir, `${f.slice(0, -3)}.out`), outBuf);
      break;
    }
  }
}
