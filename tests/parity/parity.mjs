// Native vs. wasm parity test.
//
// Runs the fixtures written by `smkaf-tools fixtures <dir>` (native build)
// through the wasm module with the same block size and parameter events,
// using the same raw ABI as the AudioWorklet, and requires bit-identical
// output and meter values.
//
// usage: node tests/parity/parity.mjs <fixtures-dir> <smkaf.wasm>
import { load, readF32, run } from '../fixtures.mjs';

const [dir, wasmPath] = process.argv.slice(2);
if (!dir || !wasmPath) {
  console.error('usage: parity.mjs <fixtures-dir> <smkaf.wasm>');
  process.exit(2);
}

const fixtures = await load(dir, wasmPath);
const { manifest, input } = fixtures;
const ch = manifest.channels;

let failed = 0;
for (const f of manifest.filters) {
  const expected = readF32(dir, `${f.name}.expected.f32`);
  const expectedMeter = readF32(dir, `${f.name}.meter.f32`);
  const output = new Float32Array(input.length);
  const meter = run(fixtures, f.kind, f.events, output);

  const a = new Uint32Array(output.buffer);
  const e = new Uint32Array(expected.buffer, expected.byteOffset, expected.length);
  let mismatch = a.findIndex((v, i) => v !== e[i]);
  const ma = new Uint32Array(meter.buffer);
  const me = new Uint32Array(expectedMeter.buffer, expectedMeter.byteOffset, expectedMeter.length);
  const meterMismatch = ma.findIndex((v, i) => v !== me[i]);

  if (mismatch < 0 && meterMismatch < 0) {
    console.log(`ok    ${f.name} (${output.length} samples, ${f.events.length} param changes)`);
  } else {
    failed++;
    if (mismatch >= 0) {
      const diff = output.reduce((m, v, i) => Math.max(m, Math.abs(v - expected[i])), 0);
      console.log(`FAIL  ${f.name}: first sample mismatch at ${mismatch} (frame ${Math.floor(mismatch / ch)}): wasm ${output[mismatch]} native ${expected[mismatch]}, max abs diff ${diff}`);
    }
    if (meterMismatch >= 0) {
      console.log(`FAIL  ${f.name}: meter mismatch at block ${meterMismatch}: wasm ${meter[meterMismatch]} native ${expectedMeter[meterMismatch]}`);
    }
  }
}
process.exit(failed ? 1 : 0);
