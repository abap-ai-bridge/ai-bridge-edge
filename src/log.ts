import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export type LogEntry = {
  event: "call" | "sign-in" | "block" | "unblock" | "rule-saved" | "rule-deleted" | "odata-switched";
  outcome: "ok" | "refused" | "error";
  reason?: string;
  person?: string;
  client?: string;
  method?: string;
  tool?: string;
  arguments?: unknown;
  rule?: { name: string; people: string[]; tools: string[] };
  entities?: string[];
  read?: boolean;
  write?: boolean;
  status?: number;
  ms?: number;
};

/** One file per day, one JSON line per event. Never contains returned data or tokens. */
export class EdgeLog {
  readonly #folder: string;
  readonly #days: number;
  #cleaned = "";

  constructor(dataDir: string, days: number) {
    this.#folder = join(dataDir, "log");
    this.#days = days;
    mkdirSync(this.#folder, { recursive: true });
    accessSync(this.#folder, constants.W_OK);
  }

  write(entry: LogEntry): void {
    const time = new Date().toISOString();
    const day = time.slice(0, 10);
    try {
      appendFileSync(join(this.#folder, `edge-${day}.jsonl`), `${JSON.stringify({ time, ...entry })}\n`, { mode: 0o600 });
      if (this.#cleaned !== day) this.#clean(day);
    } catch (error) {
      console.error("Log is not writable:", (error as Error).message); // SAP keeps its own log
    }
  }

  /** Entries of the last days, the newest first */
  read(days: number): object[] {
    const entries: object[] = [];
    for (let back = 0; back < days; back++) {
      const day = new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
      const file = join(this.#folder, `edge-${day}.jsonl`);
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, "utf8").split("\n").reverse()) {
        if (!line) continue;
        try {
          entries.push(JSON.parse(line) as object);
        } catch {
          // a line that was cut off when the computer went down
        }
      }
    }
    return entries;
  }

  #clean(today: string): void {
    this.#cleaned = today;
    const oldest = new Date(Date.parse(today) - this.#days * 86_400_000).toISOString().slice(0, 10);
    for (const name of readdirSync(this.#folder)) {
      const day = /^edge-(\d{4}-\d\d-\d\d)\.jsonl$/.exec(name)?.[1];
      if (day && day < oldest) rmSync(join(this.#folder, name));
    }
  }
}
