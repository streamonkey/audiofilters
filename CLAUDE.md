# CLAUDE.md

Audio filters for radio/playout. One Rust DSP core (`crates/smkaf-core`)
runs as a GStreamer plugin and as WebAssembly in an AudioWorklet, with
**bit-identical output** on both. README.md has the user-facing overview.

## How it is used

A filter chain is configured in the browser (npm package, `demo/`) and later
recreated in a GStreamer pipeline from the saved parameter values. So:

- Parameter automation is low priority. A parameter may restart the filter or
  jump when changed (e.g. limiter look-ahead), but if a cheap mitigation
  exists, take it (e.g. keep gain smoothers ramping).
- What matters while configuring in the browser: no clicks/pumps on normal
  parameter changes, meters that show what happens, `graph()` matching audio.

## Architecture

- `smkaf-core` (`no_std`): one module per filter, each with `PARAMS`, `DESC`
  and an `impl Filter`. `FILTERS` in `lib.rs` is the single source of truth;
  the GStreamer elements, wasm dispatch (index = kind), TS types and the demo
  UI are all generated from it. `create`/`create_with` apply values + `reset`.
- `bypass`: `create`/`create_with` wrap every filter in `Bypass`, which handles
  the `bypass` parameter (`bypass::PARAM`, last in every `PARAMS`): crossfade to
  the latency-aligned input. Filters never see that parameter.
- Shared building blocks, use them instead of re-implementing:
  - `util`: `Smoother`, `ballistics`, `one_pole`, `flush`, `DbToLin` (cached
    `exp`), `scale`, `peak`, `mean_square`, dB conversions, `CONTROL_FRAMES`.
  - `biquad`: `Coefs` (RBJ cookbook, Vicanek matched peaking),
    `Coefs::with_gain`, `Probe` (precomputed trig for responses), `State`,
    `Cascade<N>` (sections × channels, skips identity sections).
- `smkaf-wasm`: raw `extern "C"` ABI, no wasm-bindgen, no imports; I/O through
  a buffer inside wasm memory, max 128 frames per call.
- `gst-plugin-smkaf/src/element.rs`: generic `FilterImp`, one element per
  filter via `filter_elements!`. Handles latency (limiter), start-up trimming
  and draining at EOS.
- `npm/src`: `index.ts` (TS API, main-thread wasm "mirror" instance for
  `graph()`), `worklet.js` (one processor class per filter, k-rate params).
- Chains travel as a `gst-launch` line of smkaf elements (`smkafeq hp-freq=80
  ! smkaflimiter`); GStreamer parses it natively, the npm package has
  `parseChain`/`formatChain`/`createChain` for this linear subset only.
- `gstreamer/` is a git submodule of upstream GStreamer for reference only.
  Ignore it in reviews and searches.

## Rules that keep native and wasm bit-identical

- All transcendental math via `libm` (`libm::exp`, never `f64::exp`). No
  SIMD, no `mul_add`, no fast-math. Prefer `exp` over `libm::pow` (much faster).
- Smoothing and control-rate work are counted inside the filter
  (`countdown` over `CONTROL_FRAMES`), never per `process()` call, so the
  block size cannot change the result (`lib.rs` test `block_size_independent`).
- Recursive state must recover from NaN/Inf and must not go denormal:
  `flush` per sample for envelopes; biquad state via `State::flush` /
  `Cascade::flush` once per control period.
- Changing output bits is fine as long as native and wasm still agree: the
  parity fixtures are regenerated on every run, there are no golden files.
  When a refactor claims "no behaviour change", prove it by comparing the
  fixture output of `smkaf-tools fixtures` before and after (`cmp`).

## Commands

Run inside `nix develop` (direnv `use flake`).

```sh
make test         # cargo tests incl. GStreamer harness, wasm parity, worklet test
make bench        # ns/frame per filter, native + wasm (make bench-native: native only)
make gst | npm | demo
```

`make bench` reports "default" (static parameters) and "automated" (fixture
parameter events) columns; runs vary by 10-30%, so compare A/B back to back.

If crates.io is unreachable (sandbox), cargo cannot build. The core, the
tools binary and the wasm module can still be built with `rustc` directly
against the `libm` rlibs in `target/`, using the rustc version that built
them (`strings <rlib> | grep rustc`); the GStreamer crate cannot. Say so
when GStreamer changes could not be compiled.

## Working with the user

- KISS. Analyse first when asked to, and don't change code until asked.
- Measure performance claims with the benchmark; don't guess.
- One commit per logical step (`area: summary`, body says why), so each can
  be reverted or bisected. The user runs `make test` before commits of
  Rust/DSP changes; report what was and wasn't verified locally.
