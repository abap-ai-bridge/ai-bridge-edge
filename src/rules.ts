import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isToolName } from "./blocks.ts";
import { readJson, writeJson } from "./files.ts";
import { isObject } from "./json.ts";
import type { Names } from "./people.ts";

/** These people may only use these tools. `EWM_*` stands for all tools of the system EWM. */
export type Rule = { id: string; name: string; people: string[]; tools: string[] };

const isTool = (value: unknown): value is string => isToolName(value) || (typeof value === "string" && /^[A-Za-z][A-Za-z0-9-]{0,15}_\*$/.test(value));
const isPerson = (value: unknown): value is string => typeof value === "string" && /^[^\s,]{1,200}$/.test(value);

/** A rule as it may be saved, undefined if something is missing or wrong */
export function readRule(value: unknown): Omit<Rule, "id"> | undefined {
  if (!isObject(value)) return undefined;
  const { name, people, tools } = value;
  if (typeof name !== "string" || !name.trim() || name.length > 100) return undefined;
  if (!Array.isArray(people) || !people.length || !people.every(isPerson) || !Array.isArray(tools) || !tools.every(isTool)) return undefined;
  return { name: name.trim(), people: [...new Set(people.map((person) => person.toLowerCase()))].sort(), tools: [...new Set(tools)].sort() };
}

/**
 * Who may use which tools. Rules only take away: a person without a rule may use what SAP allows,
 * a person with rules only what one of them names, and only if SAP allows it too.
 */
export class Rules {
  readonly #file: string;
  #rules: Rule[] = [];

  constructor(dataDir: string) {
    this.#file = join(dataDir, "rules.json");
    const content = readJson(this.#file);
    if (content === undefined) return;
    if (!Array.isArray(content)) throw new Error(`${this.#file} is damaged`);
    this.#rules = content.map((entry: unknown) => {
      const rule = readRule(entry);
      if (!rule || !isObject(entry) || typeof entry.id !== "string") throw new Error(`${this.#file} is damaged`);
      return { id: entry.id, ...rule };
    });
  }

  list(): readonly Rule[] {
    return this.#rules;
  }

  /** undefined: there is no rule with this ID any more */
  save(values: Omit<Rule, "id">, id?: string): Rule | undefined {
    if (id !== undefined && !this.#rules.some((rule) => rule.id === id)) return undefined;
    const saved = { id: id ?? randomUUID(), ...values };
    this.#write(id === undefined ? [...this.#rules, saved] : this.#rules.map((rule) => (rule.id === id ? saved : rule)));
    return saved;
  }

  delete(id: string): Rule | undefined {
    const rule = this.#rules.find((entry) => entry.id === id);
    if (rule) this.#write(this.#rules.filter((entry) => entry !== rule));
    return rule;
  }

  has(id: string): boolean {
    return this.#rules.some((rule) => rule.id === id);
  }

  /** The system has another alias now, "" stands for none */
  rename(from: string, to: string): void {
    const move = (tool: string): string[] => {
      if (!from) return tool.endsWith("_*") ? [] : [`${to}_${tool}`];
      return [tool.startsWith(`${from}_`) ? `${to}_${tool.slice(from.length + 1)}` : tool];
    };
    this.#write(this.#rules.map((rule) => ({ ...rule, tools: rule.tools.flatMap(move) })));
  }

  /**
   * A rule for an earlier address of the account still restricts. Without any confirmed address nobody knows whether
   * a rule is meant for this person, then only a rule that names the ID of the account helps.
   */
  allows({ ever, hasAddress }: Names, tool: string): boolean {
    const own = this.#of(ever);
    if (!own.length) return hasAddress || !this.#rules.length;
    const end = tool.indexOf("_");
    return own.some(({ tools }) => tools.includes(tool) || (end > 0 && tools.includes(`${tool.slice(0, end)}_*`)));
  }

  /** For what belongs to a system and not to one tool: does the person have any tool there? Without an alias there is only one system. */
  reaches({ ever, hasAddress }: Names, alias: string): boolean {
    const own = this.#of(ever);
    if (!own.length) return hasAddress || !this.#rules.length;
    return own.some(({ tools }) => tools.some((tool) => !alias || tool.startsWith(`${alias}_`)));
  }

  /** For tools that are not free without a rule. They must be named, a star is not enough. */
  grants({ now }: Names, tool: string): boolean {
    return this.#of(now).some(({ tools }) => tools.includes(tool));
  }

  #of(names: string[]): Rule[] {
    const own = names.map((name) => name.toLowerCase());
    return this.#rules.filter(({ people }) => people.some((person) => own.includes(person)));
  }

  #write(rules: Rule[]): void {
    writeJson(this.#file, rules);
    this.#rules = rules;
  }
}
