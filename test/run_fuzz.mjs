process.env.MAKEFUN_LIB_ONLY = '1';
const { flattenBuffer } = await import('../main.ts');
const { runFuzz } = await import('./fuzz.mjs');

runFuzz(flattenBuffer, 1500);
