import fs from 'node:fs';
import path from 'node:path';
import { flattenJsonToCsvOracle } from './oracle.mjs';

const KIT_DIR = '/Users/ridho/My Project/make.fun/json-flattener-node/kit/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce-kit';
const EXAMPLES_IN = path.join(KIT_DIR, 'examples/input');
const EXAMPLES_REF = path.join(KIT_DIR, 'examples/reference');

// 1. Verify oracle on all 5 public examples
const files = fs.readdirSync(EXAMPLES_IN).filter((f) => f.endsWith('.in')).sort();
for (const file of files) {
  const id = file.slice(0, -3);
  const input = fs.readFileSync(path.join(EXAMPLES_IN, file));
  const expected = fs.readFileSync(path.join(EXAMPLES_REF, `${id}.out`));
  const actual = flattenJsonToCsvOracle(input);
  if (!actual.equals(expected)) {
    console.error(`Oracle mismatch on ${id}!`);
    console.error('Expected:', JSON.stringify(expected.toString('utf8').slice(0, 300)));
    console.error('Actual:', JSON.stringify(actual.toString('utf8').slice(0, 300)));
    process.exit(1);
  }
  console.log(`Oracle passed ${id} (${input.length} bytes -> ${actual.length} bytes)`);
}
