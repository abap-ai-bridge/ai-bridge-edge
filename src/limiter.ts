/** Calls per person in the last 60 seconds */
export class Limiter {
  readonly #max: number;
  readonly #calls = new Map<string, number[]>();
  readonly #told = new Map<string, number>();

  constructor(max: number) {
    this.#max = max;
  }

  /** Seconds to wait, 0: the call is allowed and counts */
  take(person: string): number {
    const now = Date.now();
    const recent = (this.#calls.get(person) ?? []).filter((time) => now - time < 60_000);
    this.#calls.set(person, recent);
    if (recent.length >= this.#max) return Math.ceil((recent[0]! + 60_000 - now) / 1000);
    recent.push(now);
    return 0;
  }

  /** true once a minute: refused calls do not count, so a log entry for each of them could fill the disk */
  isNews(person: string): boolean {
    const now = Date.now();
    if (now - (this.#told.get(person) ?? 0) < 60_000) return false;
    this.#told.set(person, now);
    return true;
  }
}
