import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject } from "./json.ts";

export type Block = { by: string; at: string };

/** Tools that the edge does not pass on, kept in a file. The edge does not start if the file is damaged. */
export class Blocks {
  readonly #file: string;
  readonly #tools = new Map<string, Block>();

  constructor(dataDir: string) {
    this.#file = join(dataDir, "blocked-tools.json");
    if (!existsSync(this.#file)) return;
    const content: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
    if (!isObject(content)) throw new Error(`${this.#file} is damaged`);
    for (const [tool, value] of Object.entries(content)) {
      const { by, at } = isObject(value) ? value : {};
      this.#tools.set(tool, { by: String(by ?? ""), at: String(at ?? "") });
    }
  }

  get size(): number {
    return this.#tools.size;
  }

  get(tool: string): Block | undefined {
    return this.#tools.get(tool);
  }

  names(): string[] {
    return [...this.#tools.keys()];
  }

  /** Changes the file first: a block that would be gone after a restart is not reported as done */
  set(tool: string, by: string | undefined): void {
    const next = new Map(this.#tools);
    if (by === undefined) next.delete(tool);
    else if (!next.has(tool)) next.set(tool, { by, at: new Date().toISOString() });
    writeFileSync(`${this.#file}.new`, JSON.stringify(Object.fromEntries(next), undefined, 2), { mode: 0o600 });
    renameSync(`${this.#file}.new`, this.#file);
    this.#tools.clear();
    for (const [name, block] of next) this.#tools.set(name, block);
  }
}

/** Names as MCP defines them. Anything else could reach another tool in SAP than the one checked here. */
export const isToolName = (name: unknown): name is string => typeof name === "string" && /^[\w.-]{1,128}$/.test(name);
