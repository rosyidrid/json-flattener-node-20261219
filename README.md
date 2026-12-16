# Fastest Nested JSON Flattener to Dotted CSV

[![make.fun](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![Rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/rosyidrid/json-flattener-node-20261219/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![Reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/rosyidrid/json-flattener-node-20261219/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

High-performance Node.js 22 solution for [Fastest Nested JSON Flattener to Dotted CSV](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce).

## Architecture

- **`main.ts`**: 1-line ESM trampoline (`import './main.mjs';`) minimizing Node 22 cold-start and TypeScript type-stripping overhead.
- **`main.mjs`**: Lean native `JSON.parse` + lazy `Map` trie column registry (`Object.keys`) + parallel insertion-sort/dense hybrid emitter with cached comma runs and 16 KiB streaming chunk flushes via `fs.writeSync`.
- **`test/oracle.mjs`**: Spec-compliant reference oracle.
- **`test/fuzz.mjs` & `test/run_fuzz.mjs`**: 1,500+ randomized fuzz cases + dev examples verification.
- **`test/bench.mjs`**: Local benchmark comparing `main.ts` against the reference oracle.
