// Shared by the parity test and the wasm benchmark: loads the fixtures
// written by `smkaf-tools fixtures <dir>` and runs a filter of the wasm
// module over them the way the native side does (same block size and
// parameter events), through the same raw ABI the AudioWorklet uses.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function readF32(dir, name) {
  const b = readFileSync(join(dir, name));
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}

export async function load(dir, wasmPath) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
  return { manifest, input: readF32(dir, 'input.f32'), ex: instance.exports };
}

/** Process the fixture input through filter `kind` into `output`; returns the meter after each block. */
export function run({ manifest, input, ex }, kind, events, output) {
  const { rate, channels: ch, block, blocks } = manifest;
  const meter = new Float32Array(blocks);
  const h = ex.smkaf_new(kind, rate, ch);
  const io = () => new Float32Array(ex.memory.buffer, ex.smkaf_buffer(h), block * ch);
  let next = 0;
  for (let b = 0; b < blocks; b++) {
    while (next < events.length && events[next][0] === b) {
      const [, p, v] = events[next++];
      ex.smkaf_set_param(h, p, v);
    }
    io().set(input.subarray(b * block * ch, (b + 1) * block * ch));
    ex.smkaf_process(h, block);
    output.set(io(), b * block * ch);
    meter[b] = ex.smkaf_meter(h);
  }
  ex.smkaf_free(h);
  return meter;
}
