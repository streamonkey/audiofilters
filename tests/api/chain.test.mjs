// Checks the chain description helpers of the TypeScript API (parseChain,
// formatChain, createChain, toString) in Node, with stubs for the Web Audio
// classes they use. The audio path itself is covered by the worklet and
// parity tests.
//
// usage: node tests/api/chain.test.mjs <npm/dist>
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = resolve(process.argv[2] ?? 'npm/dist');

class Node {
  outputs = [];
  connect(n) { this.outputs.push(n); return n; }
  disconnect() { this.outputs = []; }
}
globalThis.GainNode = class extends Node {};
globalThis.AudioWorkletNode = class extends Node {
  constructor(_ctx, name) {
    super();
    this.name = name;
    this.parameters = { get: () => ({ value: 0 }) };
    this.port = { postMessage() {} };
  }
};
globalThis.fetch = async (url) => new Response(readFileSync(new URL(url)));

const { AudioFilters, FILTERS, formatChain, parseChain } = await import(pathToFileURL(join(dist, 'index.js')).href);

// formatChain writes only what is given, clamped, choices and booleans by name.
assert.equal(
  formatChain([
    { filter: 'eq', params: { 'hp-freq': 80, 'hp-slope': '12db' } },
    { filter: 'compressor', params: { detector: 1, 'stereo-link': false, threshold: -100, ratio: 2.5 } },
    { filter: 'limiter' },
  ]),
  'smkafeq hp-freq=80 hp-slope=12db ! smkafcompressor detector=rms stereo-link=false threshold=-60 ratio=2.5 ! smkaflimiter',
);
assert.equal(formatChain([]), '');

// parseChain reads it back, plus what people write by hand.
assert.deepEqual(parseChain('  smkafeq   hp-freq=+.8e2 name=eq hp-slope="12db"!smkafcompressor stereo-link=t mix=1000e-1 ! smkaflimiter '), [
  { filter: 'eq', params: { 'hp-freq': 80, 'hp-slope': '12db' } },
  { filter: 'compressor', params: { 'stereo-link': true, mix: 100 } },
  { filter: 'limiter', params: {} },
]);
assert.deepEqual(parseChain(''), []);
for (const [description, error] of [
  ['audioconvert ! smkafeq', /not an smkaf element: audioconvert/],
  ['smkafeq !', /not an smkaf element: \(empty\)/],
  ['smkafeq nope=1', /smkafeq has no parameter nope/],
  ['smkafeq hp-freq', /smkafeq has no parameter hp-freq/],
  ['smkafeq hp-freq=fast', /invalid value fast for hp-freq/],
  ['smkafeq hp-freq=', /invalid value  for hp-freq/],
  ['smkafeq hp-slope=6db', /invalid value 6db for hp-slope/],
  ['smkafcompressor stereo-link=constructor', /invalid value constructor for stereo-link \(true or false\)/],
  // GStreamer ignores out-of-range values (the filter would run at its
  // default) and rejects these number formats, so the browser must not
  // accept them either.
  ['smkafeq hp-freq=5000', /invalid value 5000 for hp-freq \(10 to 1000\)/],
  ['smkafeq hp-freq=-5', /invalid value -5 for hp-freq/],
  ['smkafeq hp-freq=Infinity', /invalid value Infinity/],
  ['smkafeq hp-freq=1e400', /invalid value 1e400/],
  ['smkafeq hp-freq=0b1100100', /invalid value 0b1100100/],
  ['smkafeq hp-freq=1_00', /invalid value 1_00/],
]) {
  assert.throws(() => parseChain(description), error, description);
}

// Every parameter of every filter set to a non-default value survives
// formatChain -> parseChain (floats as the same f32).
const f32 = (chain) =>
  chain.map((e) => ({
    ...e,
    params: Object.fromEntries(Object.entries(e.params).map(([k, v]) => [k, typeof v === 'number' ? Math.fround(v) : v])),
  }));
const all = FILTERS.map((f) => ({
  filter: f.name,
  params: Object.fromEntries(
    f.params.map((p) => [
      p.name,
      p.kind === 'bool' ? !p.default : p.kind === 'choice' ? p.options[p.default === 0 ? 1 : 0] : Math.fround(p.min + (p.max - p.min) / 3),
    ]),
  ),
}));
assert.deepEqual(f32(parseChain(formatChain(all))), all);

// createChain wires the filters in series; toString writes the values that
// differ from the default, as the shortest decimals that give the same f32.
const ctx = { sampleRate: 48000, audioWorklet: { addModule: async () => {} } };
const filters = await AudioFilters.load(ctx);
const chain = filters.createChain('smkafeq hp-freq=80 ! smkafcompressor detector=rms ! smkaflimiter');
assert.deepEqual(chain.nodes.map((n) => n.node.name), ['smkaf-eq', 'smkaf-compressor', 'smkaf-limiter']);
let n = chain.input;
for (const f of chain.nodes) {
  assert.deepEqual(n.outputs, [f.node]);
  n = f.node;
}
assert.deepEqual(n.outputs, [chain.output]);
chain.nodes[0].set('hp-freq', 80.0000001); // f32 80
chain.nodes[2].set('ceiling', -0.1);
assert.equal(String(chain), 'smkafeq hp-freq=80 ! smkafcompressor detector=rms ! smkaflimiter ceiling=-0.1');
chain.nodes[1].set('detector', 'peak');
assert.equal(String(chain.nodes[1]), 'smkafcompressor');
chain.nodes[1].set('bypass', true);
assert.equal(String(chain.nodes[1]), 'smkafcompressor bypass=true');

// Errors leave nothing behind.
assert.throws(() => filters.createChain('smkafeq ! smkafreverb'), /not an smkaf element: smkafreverb/);

chain.dispose();
console.log('chain description: ok');
