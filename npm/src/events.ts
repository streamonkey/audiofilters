export type TypedListener<T> = (event: CustomEvent<T>) => void;

/**
 * `addEventListener`/`removeEventListener` of an `EventTarget`, typed by `L`:
 * event names mapped to the `detail` of their `CustomEvent` (`void` for
 * none). Only the object itself dispatches its events.
 */
export class TypedEmitter<L> {
  readonly #target = new EventTarget();

  addEventListener<K extends keyof L & string>(
    type: K,
    listener: TypedListener<L[K]> | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    this.#target.addEventListener(type, listener as EventListener | null, options);
  }

  removeEventListener<K extends keyof L & string>(
    type: K,
    listener: TypedListener<L[K]> | null,
    options?: boolean | EventListenerOptions,
  ): void {
    this.#target.removeEventListener(type, listener as EventListener | null, options);
  }

  protected dispatchEvent<K extends keyof L & string>(type: K, ...detail: L[K] extends void ? [] : [L[K]]): void {
    this.#target.dispatchEvent(new CustomEvent(type, { detail: detail[0] }));
  }
}
