process.env.MAKEFUN_LIB_ONLY = '1';
const mod = await import('../main.ts');
const { flattenBuffer } = mod.default || mod;
const { runFuzz } = await import('./fuzz.mjs');

runFuzz(flattenBuffer, 1500);
