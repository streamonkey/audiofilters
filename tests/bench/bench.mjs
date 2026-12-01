// Wasm counterpart of `smkaf-tools bench`: times every filter in the wasm
// module on the parity fixtures (same signal, block size and parameter
// events), through the same raw ABI the AudioWorklet uses, including the
// copy into and out of the wasm I/O buffer.
//
// usage: node tests/bench/bench.mjs <fixtures-dir> <smkaf.wasm>
import { load, run } from '../fixtures.mjs';

const RUNS = 5;

const [dir, wasmPath] = process.argv.slice(2);
if (!dir || !wasmPath) {
  console.error('usage: bench.mjs <fixtures-dir> <smkaf.wasm>');
  process.exit(2);
}

const fixtures = await load(dir, wasmPath);
const { manifest, input } = fixtures;
const { rate, channels: ch, block, blocks } = manifest;
const frames = blocks * block;
const output = new Float32Array(input.length);

function time(kind, events) {
  const start = performance.now();
  run(fixtures, kind, events, output);
  return performance.now() - start;
}

const best = (kind, events) => Math.min(...Array.from({ length: RUNS }, () => time(kind, events)));

const audioMs = (frames / rate) * 1000;
const pad = (s, n) => String(s).padStart(n);
console.log(`wasm: ${ch} ch, ${rate} Hz, ${block}-frame blocks, ${frames / rate} s of audio, best of ${RUNS}`);
console.log(`${'filter'.padEnd(12)} ${pad('default ns/frame', 16)} ${pad('x realtime', 12)} ${pad('automated ns/fr', 16)} ${pad('x realtime', 12)}`);
for (const f of manifest.filters) {
  const fixed = best(f.kind, []);
  const automated = best(f.kind, f.events);
  const ns = (ms) => ((ms * 1e6) / frames).toFixed(1);
  const rt = (ms) => (audioMs / ms).toFixed(0);
  console.log(`${f.name.padEnd(12)} ${pad(ns(fixed), 16)} ${pad(rt(fixed), 12)} ${pad(ns(automated), 16)} ${pad(rt(automated), 12)}`);
}
