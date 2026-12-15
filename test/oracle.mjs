// Reference oracle for "Fastest Nested JSON Flattener to Dotted CSV"

export function flattenJsonToCsvOracle(inputBuffer) {
  const data = JSON.parse(inputBuffer.toString('utf8'));
  const colSet = new Set();
  const rows = new Array(data.length);

  function walk(obj, prefix, rowMap) {
    for (const [k, v] of Object.entries(obj)) {
      const col = prefix === '' ? k : `${prefix}.${k}`;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, col, rowMap);
      } else {
        colSet.add(col);
        let cell;
        if (v === null) {
          cell = '';
        } else if (typeof v === 'string') {
          cell = v;
        } else if (typeof v === 'number' || typeof v === 'boolean') {
          cell = String(v);
        } else {
          // Array
          cell = JSON.stringify(v);
        }
        rowMap.set(col, cell);
      }
    }
  }

  for (let i = 0; i < data.length; i++) {
    const rowMap = new Map();
    walk(data[i], '', rowMap);
    rows[i] = rowMap;
  }

  const cols = Array.from(colSet).sort();

  function csvField(s) {
    if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  }

  const lines = new Array(1 + rows.length);
  lines[0] = cols.map(csvField).join(',');
  for (let i = 0; i < rows.length; i++) {
    const rowMap = rows[i];
    const cells = new Array(cols.length);
    for (let j = 0; j < cols.length; j++) {
      const val = rowMap.get(cols[j]);
      cells[j] = val === undefined ? '' : csvField(val);
    }
    lines[i + 1] = cells.join(',');
  }

  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}
