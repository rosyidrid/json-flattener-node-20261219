# Fastest Nested JSON Flattener to Dotted CSV

[![make.fun](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/competitions/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![Rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/rosyidrid/json-flattener-node-20261219/rank.svg)](https://make.fun/competitions/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![Reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/rosyidrid/json-flattener-node-20261219/reward.svg)](https://make.fun/competitions/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

High-performance Node.js 22 solution for [Fastest Nested JSON Flattener to Dotted CSV](https://make.fun/competitions/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce).

## Architecture

- **`main.ts`**: Single-pass `Buffer` byte-level JSON scanner with zero `JSON.parse` / `JSON.stringify` overhead, prototype-safe prefix-trie key resolution with open-addressed byte-hash caching, flat typed-array cell storage, and zero-copy UTF-8 slice emission.
- **`test/oracle.mjs`**: Spec-compliant reference oracle.
- **`test/fuzz.mjs` & `test/run_fuzz.mjs`**: 1,500+ randomized fuzz cases + dev examples verification.
- **`test/bench.mjs`**: Local benchmark comparing `main.ts` against the reference oracle.
