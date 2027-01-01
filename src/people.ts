import { join } from "node:path";
import { readJson, writeJson } from "./files.ts";
import { isObject } from "./json.ts";
import type { Identity } from "./oidc.ts";

/** How rules can name a person: the confirmed address now, all addresses so far, and the ID of the account */
export type Names = { now: string[]; ever: string[]; hasAddress: boolean };

/**
 * The addresses with which every account has signed in. SAP knows a person by the ID of the account, rules name
 * addresses: this file keeps a rule in force when the address of an account changes.
 */
export class People {
  readonly #file: string;
  #seen = new Map<string, string[]>();

  constructor(dataDir: string) {
    this.#file = join(dataDir, "people.json");
    const content = readJson(this.#file) ?? {};
    if (!isObject(content)) throw new Error(`${this.#file} is damaged`);
    for (const [subject, addresses] of Object.entries(content)) {
      if (!Array.isArray(addresses) || !addresses.every((address) => typeof address === "string")) throw new Error(`${this.#file} is damaged`);
      this.#seen.set(subject, addresses);
    }
  }

  /** Before the sign-in counts: if the file cannot be written nobody gets in with a forgotten address */
  remember({ subject, email }: Identity): void {
    const known = this.#seen.get(subject) ?? [];
    if (!email || known.includes(email)) return;
    const next = new Map(this.#seen).set(subject, [...known, email]);
    writeJson(this.#file, Object.fromEntries(next));
    this.#seen = next;
  }

  names({ subject, email }: Identity): Names {
    const own = `sub:${subject}`;
    const ever = new Set([...(this.#seen.get(subject) ?? []), ...(email ? [email] : [])]);
    return { now: [...(email ? [email] : []), own], ever: [...ever, own], hasAddress: ever.size > 0 };
  }

  /** Is the person on a list of the settings? Only the address of now counts there. */
  isOn(list: string[], identity: Identity): boolean {
    return this.names(identity).now.some((name) => list.includes(name.toLowerCase()));
  }

  /** Has somebody signed in with this name? `sub:` names are not checked, they come from the log. */
  isKnown(name: string): boolean {
    return name.startsWith("sub:") || [...this.#seen.values()].some((addresses) => addresses.includes(name));
  }
}
