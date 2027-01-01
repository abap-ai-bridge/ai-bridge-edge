import { accessSync, appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";

export type LogEntry = {
  event: "call" | "sign-in" | "block" | "unblock" | "rule-saved" | "rule-deleted" | "odata-switched";
  /** started: a change that is about to run, the entry with its result follows, or a call in the background, its result follows with tasks/get. question: nothing happened yet, a person is asked first */
  outcome: "ok" | "refused" | "error" | "started" | "question";
  reason?: string;
  person?: string;
  client?: string;
  method?: string;
  tool?: string;
  /** The address or name of a skill, page or prompt, or the number of a call in the background */
  target?: string;
  arguments?: unknown;
  rule?: { name: string; people: string[]; tools: string[] };
  entities?: string[];
  read?: boolean;
  write?: boolean;
  status?: number;
  /** As in the audit of SAP, field TRACE_ID */
  trace?: string;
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

  /** false: the entry is lost */
  write(entry: LogEntry): boolean {
    const time = new Date().toISOString();
    const day = time.slice(0, 10);
    try {
      appendFileSync(join(this.#folder, `edge-${day}.jsonl`), `${JSON.stringify({ time, ...entry })}\n`, { mode: 0o600 });
      if (this.#cleaned !== day) this.#clean(day);
      return true;
    } catch (error) {
      console.error("Log is not writable:", (error as Error).message);
      return false;
    }
  }

  /** Entries of the last days, the newest first and at most max */
  read(days: number, max: number): object[] {
    const entries: object[] = [];
    for (let back = 0; back < days && entries.length < max; back++) {
      const day = new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
      const file = join(this.#folder, `edge-${day}.jsonl`);
      if (!existsSync(file)) continue;
      for (const line of linesFromEnd(file)) {
        if (entries.length >= max) break;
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

/** The file can be larger than the memory, so only the end is read */
function* linesFromEnd(file: string): Generator<string> {
  const handle = openSync(file, "r");
  try {
    let rest = Buffer.alloc(0);
    for (let end = fstatSync(handle).size; end > 0;) {
      const start = Math.max(0, end - 1_000_000);
      const block = Buffer.alloc(end - start);
      readSync(handle, block, 0, block.length, start);
      const text = Buffer.concat([block, rest]);
      const first = start === 0 ? 0 : text.indexOf(10) + 1; // the first line can begin in the block before
      if (start === 0 || first > 0) {
        yield* text.subarray(first).toString("utf8").split("\n").reverse();
        rest = Buffer.from(text.subarray(0, first));
      } else rest = text;
      end = start;
    }
  } finally {
    closeSync(handle);
  }
}
