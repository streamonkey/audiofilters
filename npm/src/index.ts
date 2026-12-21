import { TypedEmitter, type TypedListener } from './events.js';
import { FILTERS } from './generated.js';

export { FILTERS, TypedEmitter };
export type { TypedListener } from './events.js';

type AnyFilter = (typeof FILTERS)[number];
export type FilterName = AnyFilter['name'];
export type FilterMeta<N extends FilterName = FilterName> = Extract<AnyFilter, { name: N }>;
export type ParamMeta<N extends FilterName = FilterName> = FilterMeta<N>['params'][number];
export type ParamName<N extends FilterName> = ParamMeta<N>['name'];
/** Widened parameter metadata, as found in `filters.json`. */
export interface ParamInfo {
  name: string;
  label: string;
  unit: string;
  kind: 'float' | 'bool' | 'choice';
  min: number;
  max: number;
  default: number;
  options?: readonly string[];
}

/** Floats are numbers, booleans may be given as boolean, choices as option name or index. */
export type ParamValue = number | boolean | string;

interface Exports {
  memory: WebAssembly.Memory;
  smkaf_new(kind: number, sampleRate: number, channels: number): number;
  smkaf_free(handle: number): void;
  smkaf_set_param(handle: number, index: number, value: number): void;
  smkaf_graph(handle: number, x: number): number;
}

export interface LoadOptions {
  /** URL of smkaf.wasm. Defaults to the file shipped next to this module. */
  wasmUrl?: string | URL;
  /** URL of worklet.js. Defaults to the file shipped next to this module. */
  workletUrl?: string | URL;
}

export interface CreateOptions<N extends FilterName> {
  /** Number of channels processed (default 2). Inputs are up/down-mixed to it. */
  channels?: number;
  /** Initial parameter values. */
  params?: Partial<Record<ParamName<N>, ParamValue>>;
}

/** One filter of a chain: its name and the parameters that differ from the default. */
export type ChainEntry = {
  [N in FilterName]: { filter: N; params?: Partial<Record<ParamName<N>, ParamValue>> };
}[FilterName];

/** Events of a {@link FilterNode}, see {@link TypedEmitter}. */
export interface FilterNodeEvents {
  /** A parameter was set with {@link FilterNode.set}; `value` as returned by {@link FilterNode.get}. */
  change: { name: string; value: number };
  /** New meter values (see {@link FilterNode.meter}), about every 10 ms. */
  meter: { value: number; inputPeak: number };
  /** The worklet reported its latency in frames. */
  latency: number;
}

/** Events of a {@link FilterChain}, see {@link TypedEmitter}. */
export interface FilterChainEvents {
  /** Filters were added, removed or moved; `nodes` is a new array. */
  change: void;
  /** A parameter of one of the filters was set (its `change` event). */
  param: { node: FilterNode<FilterName>; name: string; value: number };
}

/**
 * Parse a chain description: a GStreamer launch line of smkaf elements, e.g.
 * `smkafeq hp-freq=80 hp-slope=12db ! smkafcompressor detector=rms`, as
 * written by {@link FilterChain.toString}. GStreamer reads the same string
 * (`gst-launch-1.0`, `gst_parse_bin_from_description`). `name=` is ignored;
 * anything else that is not an smkaf element or parameter is an error.
 */
export function parseChain(description: string): ChainEntry[] {
  if (!description.trim()) return [];
  return description.split('!').map((element) => {
    const [factory = '', ...props] = element.trim().split(/\s+/);
    const meta = FILTERS.find((f) => `smkaf${f.name}` === factory);
    if (!meta) throw new Error(`not an smkaf element: ${factory || '(empty)'}`);
    const params: Record<string, ParamValue> = {};
    for (const prop of props) {
      const eq = prop.indexOf('=');
      const key = prop.slice(0, eq);
      const value = prop.slice(eq + 1).replace(/^"(.*)"$/, '$1');
      if (key === 'name') continue;
      const p = (meta.params as readonly ParamInfo[]).find((p) => p.name === key);
      if (eq < 0 || !p) throw new Error(`${factory} has no parameter ${eq < 0 ? prop : key}`);
      const v = parseValue(p, value);
      if (v === undefined) {
        const allowed = p.kind === 'float' ? `${p.min} to ${p.max}` : p.kind === 'bool' ? 'true or false' : p.options!.join(', ');
        throw new Error(`${factory}: invalid value ${value} for ${key} (${allowed})`);
      }
      params[key] = v;
    }
    return { filter: meta.name, params } as ChainEntry;
  });
}

/**
 * Write a chain description from plain objects, the counterpart of
 * {@link parseChain}:
 *
 * ```ts
 * formatChain([{ filter: 'eq', params: { 'hp-freq': 80 } }, { filter: 'limiter' }]);
 * // 'smkafeq hp-freq=80 ! smkaflimiter'
 * ```
 *
 * Values are checked and clamped like in {@link FilterNode.set}.
 */
export function formatChain(chain: readonly ChainEntry[]): string {
  return chain
    .map(({ filter, params = {} }) => {
      const meta = FILTERS.find((f) => f.name === filter);
      if (!meta) throw new Error(`unknown filter ${filter}`);
      const infos = meta.params as readonly ParamInfo[];
      const props = Object.entries(params).map(([key, value]) => {
        const p = infos.find((p) => p.name === key);
        if (!p) throw new Error(`${filter} has no parameter ${key}`);
        return formatProp(p, toNumber(p, value as ParamValue));
      });
      return [`smkaf${filter}`, ...props].join(' ');
    })
    .join(' ! ');
}

/** Only values GStreamer reads the same way: it ignores out-of-range floats
 *  (the filter would run at the default) and rejects `Infinity`, `0b...` etc. */
function parseValue(p: ParamInfo, value: string): ParamValue | undefined {
  if (p.kind === 'choice') return p.options?.includes(value) ? value : undefined;
  if (p.kind === 'bool') {
    const v = value.toLowerCase();
    return ['true', 'yes', 't', '1'].includes(v) ? true : ['false', 'no', 'f', '0'].includes(v) ? false : undefined;
  }
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(value)) return undefined;
  const n = Math.fround(Number(value));
  return n >= p.min && n <= p.max ? n : undefined;
}

/** Convert to the number the filter uses, like `ParamInfo::sanitize` in Rust: NaN becomes the
 *  default, then clamped, and rounded for booleans and choices. Choices may be given by name. */
function toNumber(p: ParamInfo, value: ParamValue): number {
  if (typeof value === 'string') {
    const o = p.options?.indexOf(value) ?? -1;
    if (o < 0) throw new Error(`invalid value ${value} for ${p.name}`);
    return o;
  }
  const n = Number(value);
  const v = Number.isNaN(n) ? p.default : Math.min(p.max, Math.max(p.min, n));
  return p.kind === 'float' ? v : Math.round(v);
}

/** `name=value` as GStreamer reads it; `v` as returned by {@link toNumber}. */
function formatProp(p: ParamInfo, v: number): string {
  const value = p.kind === 'bool' ? String(v !== 0) : p.kind === 'choice' ? p.options![v] : formatFloat(Math.fround(v));
  return `${p.name}=${value}`;
}

/** Shortest decimal that reads back as the same f32 (sliders produce values like 79.99999237). */
function formatFloat(v: number): string {
  for (let digits = 1; digits <= 9; digits++) {
    const s = String(Number(v.toPrecision(digits)));
    if (Math.fround(Number(s)) === v) return s;
  }
  return String(v);
}

const worklets = new WeakMap<BaseAudioContext, Promise<void>>();

async function compile(url: string | URL): Promise<WebAssembly.Module> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`failed to load ${url}: ${response.status}`);
  if (response.headers.get('content-type')?.startsWith('application/wasm')) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

/**
 * Entry point: loads the wasm module and registers the worklet processors
 * on an AudioContext, then creates filter nodes.
 *
 * ```ts
 * const filters = await AudioFilters.load(ctx);
 * const comp = filters.create('compressor', { params: { threshold: -24 } });
 * source.connect(comp.node).connect(ctx.destination);
 * ```
 */
export class AudioFilters {
  private constructor(
    readonly context: BaseAudioContext,
    readonly module: WebAssembly.Module,
    private readonly mirror: Exports,
  ) {}

  static async load(context: BaseAudioContext, options: LoadOptions = {}): Promise<AudioFilters> {
    const wasmUrl = options.wasmUrl ?? new URL('./smkaf.wasm', import.meta.url);
    const workletUrl = options.workletUrl ?? new URL('./worklet.js', import.meta.url);

    let registered = worklets.get(context);
    if (!registered) {
      registered = context.audioWorklet.addModule(workletUrl);
      worklets.set(context, registered);
      registered.catch(() => worklets.delete(context));
    }
    const [module] = await Promise.all([compile(wasmUrl), registered]);
    // A main-thread instance mirrors every node's parameters so graphs can
    // be computed synchronously with the same code as the audio path.
    const instance = await WebAssembly.instantiate(module, {});
    return new AudioFilters(context, module, instance.exports as unknown as Exports);
  }

  create<N extends FilterName>(name: N, options: CreateOptions<N> = {}): FilterNode<N> {
    const kind = FILTERS.findIndex((f) => f.name === name);
    if (kind < 0) throw new Error(`unknown filter ${name}`);
    return new FilterNode<N>(this.context, this.module, this.mirror, kind, options);
  }

  /**
   * Create the filters of a chain description (see {@link parseChain}), connected in series.
   * An empty description gives a chain that passes audio through, to be filled with `add`.
   */
  createChain(description: string, options: { channels?: number } = {}): FilterChain {
    return new FilterChain(this, parseChain(description), options);
  }
}

/**
 * Filters connected in series between `input` and `output`, created with
 * {@link AudioFilters.createChain}. Emits `change` when filters are added,
 * removed or moved and `param` when one of their parameters is set.
 */
export class FilterChain extends TypedEmitter<FilterChainEvents> {
  /** Connect the source here. */
  readonly input: GainNode;
  /** Connect this to the destination. */
  readonly output: GainNode;
  #nodes: readonly FilterNode<FilterName>[] = [];
  readonly #filters: AudioFilters;
  readonly #channels: number | undefined;
  readonly #listeners = new Map<FilterNode<FilterName>, TypedListener<FilterNodeEvents['change']>>();

  /** @internal use {@link AudioFilters.createChain} */
  constructor(filters: AudioFilters, entries: readonly ChainEntry[], options: { channels?: number }) {
    super();
    this.#filters = filters;
    this.#channels = options.channels;
    this.input = new GainNode(filters.context);
    this.output = new GainNode(filters.context);
    this.input.connect(this.output);
    try {
      for (const e of entries) this.add(e.filter, e.params);
    } catch (err) {
      this.dispose();
      throw err;
    }
  }

  /** The filters in processing order; a new array after each change. */
  get nodes(): readonly FilterNode<FilterName>[] {
    return this.#nodes;
  }

  /** Create a filter and insert it before position `index` (default: at the end). */
  add<N extends FilterName>(filter: N, params?: CreateOptions<N>['params'], index = this.#nodes.length): FilterNode<N> {
    this.#check(index, this.#nodes.length);
    const node = this.#filters.create(filter, { channels: this.#channels, params });
    const any = node as unknown as FilterNode<FilterName>;
    const listener: TypedListener<FilterNodeEvents['change']> = (e) =>
      this.dispatchEvent('param', { node: any, ...e.detail });
    this.#listeners.set(any, listener);
    any.addEventListener('change', listener);
    this.#insert(any, index);
    this.dispatchEvent('change');
    return node;
  }

  /** Take a filter out of the chain and dispose it. */
  remove<N extends FilterName>(node: FilterNode<N>): void {
    const any = node as unknown as FilterNode<FilterName>;
    this.#extract(this.#position(any));
    any.removeEventListener('change', this.#listeners.get(any)!);
    this.#listeners.delete(any);
    node.dispose();
    this.dispatchEvent('change');
  }

  /** Move a filter to position `index`; it keeps its state. */
  move<N extends FilterName>(node: FilterNode<N>, index: number): void {
    const any = node as unknown as FilterNode<FilterName>;
    const from = this.#position(any);
    this.#check(index, this.#nodes.length - 1);
    if (index === from) return;
    this.#extract(from);
    this.#insert(any, index);
    this.dispatchEvent('change');
  }

  /** The chain description with the current values, see {@link parseChain}. */
  toString(): string {
    return this.#nodes.join(' ! ');
  }

  /** Dispose all filters and disconnect `input` and `output`. Emits no events. */
  dispose(): void {
    for (const [n, listener] of this.#listeners) n.removeEventListener('change', listener);
    this.#listeners.clear();
    for (const n of this.#nodes) n.dispose();
    this.#nodes = [];
    this.input.disconnect();
    this.output.disconnect();
  }

  // Only the links that change are touched, so the rest of the chain keeps
  // running and other connections of the nodes (e.g. analysers) survive.
  #at(i: number): AudioNode {
    return i < 0 ? this.input : i < this.#nodes.length ? this.#nodes[i].node : this.output;
  }

  #insert(n: FilterNode<FilterName>, i: number): void {
    const [prev, next] = [this.#at(i - 1), this.#at(i)];
    prev.disconnect(next);
    prev.connect(n.node).connect(next);
    this.#nodes = [...this.#nodes.slice(0, i), n, ...this.#nodes.slice(i)];
  }

  #extract(i: number): void {
    const [prev, node, next] = [this.#at(i - 1), this.#at(i), this.#at(i + 1)];
    prev.disconnect(node);
    node.disconnect(next);
    prev.connect(next);
    this.#nodes = this.#nodes.filter((_, j) => j !== i);
  }

  #position(node: FilterNode<FilterName>): number {
    const i = this.#nodes.indexOf(node);
    if (i < 0) throw new Error('filter is not in this chain');
    return i;
  }

  #check(index: number, max: number): void {
    if (!Number.isInteger(index) || index < 0 || index > max) throw new RangeError(`invalid position ${index} (0 to ${max})`);
  }
}

/**
 * One filter as AudioWorkletNode, created with {@link AudioFilters.create}.
 * Emits `change` when a parameter is set, `meter` and `latency`.
 */
export class FilterNode<N extends FilterName> extends TypedEmitter<FilterNodeEvents> {
  readonly node: AudioWorkletNode;
  readonly meta: FilterMeta<N>;
  readonly channels: number;
  /** Latest meter value (see `meta.meter`), updated about every 10 ms, right before the `meter` event. */
  meter = 0;
  /**
   * Highest input sample of all channels since the last meter update, in dBFS
   * (`-Infinity` for silence). Updated together with `meter`, right before
   * the `meter` event; stays `-Infinity` for filters without a meter.
   */
  inputPeak = -Infinity;
  /** Processing latency in frames, as reported by the worklet. */
  latency = 0;
  /** Resolves once the worklet has instantiated the filter (until then audio passes through). */
  readonly ready: Promise<void>;

  private readonly params: readonly ParamInfo[];
  private readonly current: Float32Array;
  private mirrorHandle: number;
  private rejectReady!: (err: Error) => void;

  /** @internal use {@link AudioFilters.create} */
  constructor(
    context: BaseAudioContext,
    module: WebAssembly.Module,
    private readonly mirror: Exports,
    kind: number,
    options: CreateOptions<N>,
  ) {
    super();
    this.meta = FILTERS[kind] as unknown as FilterMeta<N>;
    this.params = FILTERS[kind].params as readonly ParamInfo[];
    this.channels = options.channels ?? 2;
    this.current = Float32Array.from(this.params, (p) => p.default);

    const parameterData: Record<string, number> = {};
    for (const [name, value] of Object.entries(options.params ?? {})) {
      const i = this.index(name);
      this.current[i] = toNumber(this.params[i], value as ParamValue);
      parameterData[name] = this.current[i];
    }

    this.node = new AudioWorkletNode(context, `smkaf-${this.meta.name}`, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: this.channels,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      outputChannelCount: [this.channels],
      parameterData,
      processorOptions: { module, channels: this.channels },
    });

    this.ready = new Promise((resolve, reject) => {
      this.rejectReady = reject;
      this.node.port.onmessage = (e: MessageEvent) => {
        const msg = e.data;
        if (msg.type === 'meter') {
          this.meter = msg.value;
          this.inputPeak = msg.inputPeak;
          this.dispatchEvent('meter', { value: msg.value, inputPeak: msg.inputPeak });
        } else if (msg.type === 'latency') {
          this.latency = msg.frames;
          this.dispatchEvent('latency', msg.frames);
        } else if (msg.type === 'ready') {
          resolve();
        } else if (msg.type === 'error') {
          reject(new Error(msg.message));
        }
      };
    });

    this.mirrorHandle = mirror.smkaf_new(kind, context.sampleRate, this.channels);
    this.current.forEach((v, i) => mirror.smkaf_set_param(this.mirrorHandle, i, v));
  }

  /** The AudioParam of a parameter, for automation. */
  param(name: ParamName<N>): AudioParam {
    const p = this.node.parameters.get(name);
    if (!p) throw new Error(`unknown parameter ${name}`);
    return p;
  }

  set(name: ParamName<N>, value: ParamValue): void {
    const handle = this.handle();
    const i = this.index(name);
    const v = toNumber(this.params[i], value);
    this.current[i] = v;
    this.param(name).value = v;
    this.mirror.smkaf_set_param(handle, i, v);
    this.dispatchEvent('change', { name, value: v });
  }

  /** Current value as number (booleans 0/1, choices as index). */
  get(name: ParamName<N>): number {
    return this.current[this.index(name)];
  }

  /** Current value of a choice parameter as option name. */
  getChoice(name: ParamName<N>): string | undefined {
    return this.params[this.index(name)].options?.[this.get(name)];
  }

  /** All current values: floats as numbers, booleans as booleans, choices as option names. */
  values(): Record<ParamName<N>, ParamValue> {
    const out: Record<string, ParamValue> = {};
    this.params.forEach((p, i) => {
      const v = this.current[i];
      out[p.name] = p.kind === 'bool' ? v !== 0 : p.kind === 'choice' ? p.options![v] : v;
    });
    return out as Record<ParamName<N>, ParamValue>;
  }

  /** This filter as GStreamer element with the parameters that differ from their default (see {@link parseChain}). */
  toString(): string {
    const props = this.params.filter((p, i) => this.current[i] !== Math.fround(p.default));
    return [`smkaf${this.meta.name}`, ...props.map((p) => formatProp(p, this.current[this.index(p.name)]))].join(' ');
  }

  /**
   * Evaluate the filter's graph (`meta.graph`): for "transfer" `xs` are
   * input levels in dBFS, for "frequency" frequencies in Hz. Uses the values
   * set through {@link set}, not AudioParam automation.
   */
  graph(xs: ArrayLike<number>): Float32Array {
    const out = new Float32Array(xs.length);
    const handle = this.handle();
    for (let i = 0; i < xs.length; i++) out[i] = this.mirror.smkaf_graph(handle, xs[i]);
    return out;
  }

  /** Clear the filter's signal state (delay lines, envelopes). */
  reset(): void {
    this.node.port.postMessage({ type: 'reset' });
  }

  dispose(): void {
    // A processor disposed before it started never reports; reject (no-op if
    // `ready` already settled) without an unhandled rejection for callers
    // that never awaited it.
    this.ready.catch(() => {});
    this.rejectReady(new Error(`${this.meta.name} node is disposed`));
    this.node.disconnect();
    this.node.port.postMessage({ type: 'dispose' });
    if (this.mirrorHandle) this.mirror.smkaf_free(this.mirrorHandle);
    this.mirrorHandle = 0;
  }

  private handle(): number {
    if (!this.mirrorHandle) throw new Error(`${this.meta.name} node is disposed`);
    return this.mirrorHandle;
  }

  private index(name: string): number {
    const i = this.params.findIndex((p) => p.name === name);
    if (i < 0) throw new Error(`${this.meta.name} has no parameter ${name}`);
    return i;
  }
}
