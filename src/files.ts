import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** undefined: there is no such file. A damaged file is an error, because a lost restriction must not go unnoticed. */
export function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is damaged`);
  }
}

/** Replaces the file in one step, so that a crash leaves either the old or the new content */
export function writeJson(file: string, content: unknown): void {
  writeFileSync(`${file}.new`, `${JSON.stringify(content, undefined, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}
