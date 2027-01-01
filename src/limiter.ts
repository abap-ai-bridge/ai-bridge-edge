const windowMs = 60_000;
const maxNames = 10_000;

/** Calls per person or address in the last 60 seconds */
export class Limiter {
  readonly #max: number;
  readonly #calls = new Map<string, number[]>();

  constructor(max: number) {
    this.#max = max;
  }

  /** Seconds to wait, 0: the call is allowed and counts */
  take(name: string): number {
    const now = Date.now();
    const recent = (this.#calls.get(name) ?? []).filter((time) => now - time < windowMs);
    if (this.#calls.size >= maxNames) for (const [old, times] of this.#calls) if (now - times.at(-1)! >= windowMs) this.#calls.delete(old);
    if (recent.length >= this.#max) return Math.ceil((recent[0]! + windowMs - now) / 1000);
    recent.push(now);
    this.#calls.set(name, recent);
    return 0;
  }
}

/** true once a minute for the same thing, so that refused requests cannot fill the log */
export class News {
  readonly #told = new Map<string, number>();

  is(name: string): boolean {
    const now = Date.now();
    if (now - (this.#told.get(name) ?? 0) < windowMs) return false;
    if (this.#told.size >= maxNames) for (const [old, time] of this.#told) if (now - time >= windowMs) this.#told.delete(old);
    if (this.#told.size >= maxNames) return false;
    this.#told.set(name, now);
    return true;
  }
}
