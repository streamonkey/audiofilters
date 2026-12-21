# smkaf — streaMonkey audio filters

Audio filters for radio and playout. The same Rust DSP code runs as a
**GStreamer** plugin (`smkaf`, Arch package `gst-plugin-smkaf`) and in the
**browser** (npm `audiofilters`, WebAssembly + AudioWorklet), with
bit-identical output on both.

| Filter | GStreamer element | What it does | Meter |
|---|---|---|---|
| `compressor` | `smkafcompressor` | Soft-knee compressor: peak/RMS, stereo link, dry/wet mix | gain reduction (dB) |
| `limiter` | `smkaflimiter` | Look-ahead brickwall limiter, stereo-linked | gain reduction (dB) |
| `gate` | `smkafgate` | Noise gate with hysteresis, hold and range | gain (dB) |
| `eq` | `smkafeq` | High-pass 12/24 dB/oct, low shelf, 3 peaking bands, high shelf, low-pass | – |
| `graphiceq` | `smkafgraphiceq` | 20-band graphic EQ (22 Hz–16 kHz, ±12 dB), curve passes through the sliders | – |
| `deesser` | `smkafdeesser` | Split-band or wideband de-esser, sidechain listen | gain reduction (dB) |
| `leveler` | `smkafleveler` | Slow AGC towards a target level, holds during pauses | gain (dB) |
| `stereo` | `smkafstereo` | Gain, width, balance, mono, channel swap, polarity | phase correlation |

Every filter also has a `bypass` parameter (default `false`). Switching it
crossfades to the input, keeps the latency (limiter) and lets the filter keep
running in the background, so it costs the same CPU time but does not have to
settle when switched back on. While bypassed, dB meters read 0 and `graph()`
is neutral; the correlation meter keeps measuring the filter's output.

## Layout

```text
flake.nix                    dev shell (Rust + wasm32, GStreamer, Node, binaryen)
crates/smkaf-core/           DSP (no_std), one module per filter + parameter metadata
crates/gst-plugin-smkaf/     GStreamer plugin, elements generated from the metadata
crates/smkaf-wasm/           wasm ABI for the AudioWorklet
crates/smkaf-tools/          metadata export, parity fixtures, native benchmark
npm/                         npm package: TS API, worklet, build script
demo/                        browser playground (testing only)
packaging/                   Arch PKGBUILD, Nix package
tests/                       native-vs-wasm parity, worklet test, wasm benchmark
```

## Development

```sh
nix develop          # or: direnv with "use flake"
make test            # all tests, including native-vs-wasm parity
make gst             # target/release/libgstsmkaf.so
make npm             # npm/dist
make demo            # playground at http://localhost:5173
make bench           # ns/frame per filter, native and wasm
```

Nix only sees files that are tracked or staged in git.

### GStreamer

`nix develop` puts `target/release` and `target/debug` on `GST_PLUGIN_PATH`:

```sh
gst-inspect-1.0 smkafcompressor
gst-launch-1.0 filesrc location=in.wav ! wavparse ! audioconvert \
  ! smkafeq hp-freq=80 band3-gain=2 \
  ! smkafleveler ! smkafcompressor threshold=-24 ratio=3 makeup=4 \
  ! smkafdeesser ! smkaflimiter ceiling=-1 \
  ! audioconvert ! autoaudiosink
```

- Input/output: interleaved `F32LE`, any sample rate and channel count.
- Parameters can be changed while playing. Choices are strings
  (`detector=rms`, `hp-slope=12db`). Meters are read-only properties, updated
  per buffer.
- `smkaflimiter` reports its look-ahead as latency. Output is timestamped and
  trimmed so it stays sample-aligned with the input, and the tail is flushed
  at EOS.

### Chains

A chain configured in the browser is passed around as a `gst-launch` line of
smkaf elements (the playground shows it, the npm package writes and reads
it):

```text
smkafeq hp-freq=80 band3-gain=1.5 ! smkafcompressor threshold=-24 detector=rms ! smkaflimiter ceiling=-1
```

Only parameters that differ from their default are written. Use it as is:

```sh
gst-launch-1.0 … ! audioconvert ! smkafeq hp-freq=80 band3-gain=1.5 ! … ! smkaflimiter ceiling=-1 ! audioconvert ! …
```

or in an application with `gst_parse_bin_from_description(chain, TRUE, &err)`,
which gives a bin with ghost pads. Add `name=…` to an element to look it up
for its meter; the npm package ignores `name`.

### Browser

The npm package is attached to each GitHub release (not on npmjs.com):

```sh
npm install https://github.com/streamonkey/audiofilters/releases/download/v0.4.1/audiofilters-0.4.1.tgz
```

```ts
import { AudioFilters, formatChain, parseChain } from 'audiofilters';

const ctx = new AudioContext();
const filters = await AudioFilters.load(ctx);
const comp = filters.create('compressor', { params: { threshold: -24, ratio: 3 } });
const limiter = filters.create('limiter', { params: { ceiling: -1 } });
source.connect(comp.node).connect(limiter.node).connect(ctx.destination);

comp.set('detector', 'rms');                 // parameter names and values are typed
comp.set('bypass', true);                    // without clicks, see above
comp.addEventListener('meter', (e) => console.log(e.detail.value));  // gain reduction in dB, about every 10 ms
comp.addEventListener('change', (e) => console.log(e.detail.name, e.detail.value));  // after set()
comp.meter; comp.inputPeak;                  // latest meter value, input peak in dBFS
const curve = comp.graph([-60, -40, -20, 0]); // static curve, same code as the audio path
comp.param('threshold');                     // the AudioParam, for automation

// a chain description (see Chains above), connected in series
const chain = filters.createChain('smkafeq hp-freq=80 ! smkaflimiter ceiling=-1');
source.connect(chain.input);
chain.output.connect(ctx.destination);
String(chain);                               // the description with the current values

// edit a chain, or start with an empty one: filters.createChain('')
const eq = chain.add('eq', { 'hp-freq': 80 }, 0);  // at position 0, default: at the end
chain.move(eq, 1);                           // keeps the filter's state
chain.remove(eq);                            // also disposes it
chain.addEventListener('change', () => {});  // filters added, removed or moved; chain.nodes is a new array
chain.addEventListener('param', (e) => {});  // e.detail: { node, name, value } of any filter's set()

formatChain([{ filter: 'eq', params: { 'hp-freq': 80 } }]);  // 'smkafeq hp-freq=80'
parseChain('smkafeq hp-freq=80');            // [{ filter: 'eq', params: { 'hp-freq': 80 } }]
```

Events are `CustomEvent`s with the data in `detail`; pass `{ signal }` to
`addEventListener` to remove listeners with an `AbortController`. In Svelte 5,
for example:

```ts
$effect(() => {
  const ac = new AbortController();
  chain.addEventListener('change', () => (nodes = chain.nodes), { signal: ac.signal });
  return () => ac.abort();
});
```

`graph()` follows values set with `set()`, not AudioParam automation.
`worklet.js` and `smkaf.wasm` are found via `import.meta.url` (works in Vite
without configuration); pass `wasmUrl` / `workletUrl` to `AudioFilters.load()`
to override.

## Releasing

```sh
scripts/set-version.sh 0.2.0   # Cargo workspace, npm/package.json, PKGBUILD
git commit -am 'Release 0.2.0' && git tag v0.2.0
git push origin master v0.2.0   # --tags alone would not update master
```

The tag runs the release workflow: it runs the tests, builds the npm tarball
(`npm pack`) and the Arch package and creates a GitHub release with both.

### Arch package

```sh
make arch-src                 # packaging/arch/smkaf-<version>.tar.gz
cd packaging/arch && makepkg  # gst-plugin-smkaf-<version>-1-x86_64.pkg.tar.zst
```

`make arch-docker` (or `DOCKER=podman make arch-docker`) builds and
smoke-tests it in a clean container instead.

In an Arch-based Docker image, install it from the GitHub release:

```dockerfile
FROM archlinux:base
ARG SMKAF_VERSION=0.4.1
RUN pacman -Syu --noconfirm \
 && curl -fsSLo /tmp/smkaf.pkg.tar.zst https://github.com/streamonkey/audiofilters/releases/download/v${SMKAF_VERSION}/gst-plugin-smkaf-${SMKAF_VERSION}-1-x86_64.pkg.tar.zst \
 && pacman -U --noconfirm /tmp/smkaf.pkg.tar.zst \
 && rm /tmp/smkaf.pkg.tar.zst \
 && pacman -Scc --noconfirm
```

Keep the `-Syu`: Arch does not support partial upgrades. The package is not
signed: given a URL, `pacman -U` also fetches `<url>.sig` and fails, so
download it first (local files need no signature).

### NixOS

The flake provides `packages.<system>.gst-plugin-smkaf` and `overlays.default`:

```sh
nix build .#gst-plugin-smkaf
GST_PLUGIN_PATH=$PWD/result/lib/gstreamer-1.0 gst-inspect-1.0 smkaf
```

System-wide:

```nix
inputs.smkaf.url = "github:streamonkey/audiofilters";

# in the NixOS module
nixpkgs.overlays = [ inputs.smkaf.overlays.default ];
environment.systemPackages = [ pkgs.gst-plugin-smkaf ];
```

GStreamer applications find the elements after a re-login.

## Adding a filter

1. Add `crates/smkaf-core/src/<name>.rs` with `PARAMS` (ending with
   `bypass::PARAM`), `DESC`, an `impl Filter` and unit tests (`compressor.rs`
   is a good template).
2. Add it to `pub mod` and `FILTERS` in `lib.rs`.
3. Add one line to `filter_elements!` in `crates/gst-plugin-smkaf/src/lib.rs`.

GStreamer properties, wasm dispatch, TypeScript types, the playground and the
parity tests all follow from the metadata.

To keep native and wasm identical in `smkaf-core`:

- all math through `libm` (`libm::exp`, not `f64::exp`); no SIMD, `mul_add`
  or fast-math
- smoothing and control-rate counters live inside the filter, never per
  `process()` call, so the block size cannot change the result
- flush recursive state (`util::flush`, `biquad::State::flush`)

## License

MIT, see [LICENSE](LICENSE).
