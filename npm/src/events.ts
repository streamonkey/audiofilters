export type TypedListener<T> = (event: CustomEvent<T>) => void;

/**
 * An `EventTarget` whose events are typed by `L`: event names mapped to the
 * `detail` of their `CustomEvent` (`void` for none). `target` and
 * `currentTarget` of the events are the emitter itself.
 */
export class TypedEmitter<L> extends EventTarget {
  protected emit<K extends keyof L & string>(type: K, ...detail: L[K] extends void ? [] : [L[K]]): void {
    this.dispatchEvent(new CustomEvent(type, { detail: detail[0] }));
  }
}

// The typed overloads; the untyped ones keep it an EventTarget.
export interface TypedEmitter<L> {
  addEventListener<K extends keyof L & string>(
    type: K,
    listener: TypedListener<L[K]> | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener<K extends keyof L & string>(
    type: K,
    listener: TypedListener<L[K]> | null,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
}
