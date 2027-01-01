import { createHash, randomBytes } from "node:crypto";

export const randomToken = (): string => randomBytes(32).toString("base64url");
export const sha256 = (text: string): string => createHash("sha256").update(text).digest("base64url");

/** Values that expire, in memory only. The oldest entry leaves when the store is full. */
export class ExpiringMap<T> {
  readonly #entries = new Map<string, { value: T; expires: number }>();
  readonly #max: number;

  constructor(max: number) {
    this.#max = max;
  }

  /** No room for one more, unlike set() this pushes nobody out */
  get isFull(): boolean {
    const now = Date.now();
    if (this.#entries.size >= this.#max) for (const [old, entry] of this.#entries) if (entry.expires <= now) this.#entries.delete(old);
    return this.#entries.size >= this.#max;
  }

  set(key: string, value: T, ttlMs: number): void {
    const now = Date.now();
    this.#entries.delete(key);
    if (this.#entries.size >= this.#max) {
      for (const [old, entry] of this.#entries) if (entry.expires <= now) this.#entries.delete(old);
      const oldest = this.#entries.keys().next();
      if (this.#entries.size >= this.#max && !oldest.done) this.#entries.delete(oldest.value);
    }
    this.#entries.set(key, { value, expires: now + ttlMs });
  }

  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expires > Date.now()) return entry.value;
    this.#entries.delete(key);
    return undefined;
  }

  /** Reads a value that may be used only once */
  take(key: string): T | undefined {
    const value = this.get(key);
    this.#entries.delete(key);
    return value;
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }
}
