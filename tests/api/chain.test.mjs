// Checks the chain description helpers of the TypeScript API (parseChain,
// formatChain, createChain and editing, toString, events) in Node, with stubs for the Web Audio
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
  disconnect(n) {
    if (!n) { this.outputs = []; return; }
    assert.ok(this.outputs.includes(n), 'disconnect: not connected'); // InvalidAccessError in browsers
    this.outputs = this.outputs.filter((o) => o !== n);
  }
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
/** The chain consists of `names`, and its nodes are connected in exactly that order. */
function assertWired(chain, names) {
  assert.deepEqual(chain.nodes.map((f) => f.meta.name), names);
  const path = [chain.input, ...chain.nodes.map((f) => f.node), chain.output];
  for (let i = 0; i + 1 < path.length; i++) {
    assert.equal(path[i].outputs.length, 1);
    assert.equal(path[i].outputs[0], path[i + 1]);
  }
}
assertWired(chain, ['eq', 'compressor', 'limiter']);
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

// A chain built from scratch: add, move and remove keep it connected in order.
const edit = filters.createChain('');
assertWired(edit, []);
assert.equal(String(edit), '');
const limiter = edit.add('limiter', { ceiling: -2 });
const eq = edit.add('eq', {}, 0);
const gate = edit.add('gate', undefined, 1);
assertWired(edit, ['eq', 'gate', 'limiter']);
eq.set('hp-freq', 80);
assert.equal(String(edit), 'smkafeq hp-freq=80 ! smkafgate ! smkaflimiter ceiling=-2');
edit.move(eq, 2);
assertWired(edit, ['gate', 'limiter', 'eq']);
edit.move(eq, 0);
assertWired(edit, ['eq', 'gate', 'limiter']);
edit.move(gate, 1);
assertWired(edit, ['eq', 'gate', 'limiter']);
assert.equal(eq.get('hp-freq'), 80);

// Meter messages update the values before the meter event.
assert.equal(gate.inputPeak, -Infinity);
let seen;
const meters = [];
gate.addEventListener('meter', (e) => { seen = [e.detail.value, gate.meter, gate.inputPeak]; meters.push(e.detail); });
gate.addEventListener('meter', (e) => meters.push(e.detail.value));
gate.node.port.onmessage({ data: { type: 'meter', value: -3, inputPeak: -12 } });
assert.deepEqual(seen, [-3, -3, -12]);
assert.deepEqual(meters, [{ value: -3, inputPeak: -12 }, -3]);
let latency;
gate.addEventListener('latency', (e) => { latency = [e.detail, gate.latency]; });
gate.node.port.onmessage({ data: { type: 'latency', frames: 64 } });
assert.deepEqual(latency, [64, 64]);

// Events: change on structure edits (with a new nodes array), param for any
// filter's set(), change on the node itself.
const events = [];
const log = (e) => events.push(e.type === 'param' ? [e.type, e.detail.node.meta.name, e.detail.name, e.detail.value] : [e.type]);
edit.addEventListener('change', log);
edit.addEventListener('param', log);
const before = edit.nodes;
edit.move(gate, 0);
assert.notEqual(edit.nodes, before);
assert.deepEqual(before.map((f) => f.meta.name), ['eq', 'gate', 'limiter']);
edit.move(gate, 0); // no-op, no event
edit.move(gate, 1);
const nodeEvents = [];
gate.addEventListener('change', (e) => {
  assert.equal(e.target, gate);
  nodeEvents.push(e.detail);
});
assert.ok(gate instanceof EventTarget && edit instanceof EventTarget);
gate.set('threshold', -40);
gate.set('bypass', true);
assert.deepEqual(nodeEvents, [{ name: 'threshold', value: -40 }, { name: 'bypass', value: 1 }]);
assert.deepEqual(events, [['change'], ['change'], ['param', 'gate', 'threshold', -40], ['param', 'gate', 'bypass', 1]]);
gate.set('bypass', false);
edit.removeEventListener('change', log);
edit.removeEventListener('param', log);
events.length = 0;

// Invalid edits change nothing.
assert.throws(() => edit.add('eq', {}, 4), RangeError);
assert.throws(() => edit.add('eq', { nope: 1 }), /eq has no parameter nope/);
assert.throws(() => edit.move(eq, 3), RangeError);
assertWired(edit, ['eq', 'gate', 'limiter']);

// Other connections of a node survive edits around it.
const tap = new Node();
eq.node.connect(tap);
edit.addEventListener('change', log);
edit.remove(gate);
assert.deepEqual(events, [['change']]);
edit.removeEventListener('change', log);
assert.deepEqual(eq.node.outputs.map((o) => o === tap), [true, false]);
eq.node.disconnect(tap);
assertWired(edit, ['eq', 'limiter']);
assert.throws(() => edit.remove(gate), /not in this chain/);
assert.throws(() => gate.set('bypass', true), /disposed/);
edit.remove(eq);
edit.remove(limiter);
assertWired(edit, []);
edit.dispose();
console.log('chain description: ok');
