process.env.MAKEFUN_LIB_ONLY = '1';
const mod = await import('../main.ts');
const { flattenTinyBuffer, flattenLargeBuffer } = mod.default || mod;
const { runFuzz } = await import('./fuzz.mjs');

console.log('=== Fuzzing Tiny Path (<32KB, f.cjs) ===');
runFuzz(flattenTinyBuffer, 1500);

console.log('=== Fuzzing Large Path (>=32KB, s.cjs) ===');
runFuzz(flattenLargeBuffer, 1500);
