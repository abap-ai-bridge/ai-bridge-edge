import { join } from "node:path";
import type { Blocks } from "./blocks.ts";
import type { SystemConfig } from "./config.ts";
import { readJson, writeJson } from "./files.ts";
import { isObject } from "./json.ts";
import type { ODataServices } from "./odata.ts";
import type { Rules } from "./rules.ts";

type Known = { url: string; services: Record<string, string>; removed?: boolean };

const address = (url: URL | undefined): string => (url ? `${url.origin}${url.pathname.replace(/\/$/, "")}?${url.searchParams.get("sap-client") ?? ""}` : "");

/**
 * Blocks, rules and OData switches name a system by its alias. If an alias is new or stands for another system they
 * would silently apply to nothing or to the wrong one. A new alias for the same address takes them along, everything
 * else stops the start until somebody has checked it.
 */
export function checkSystems(dataDir: string, systems: SystemConfig[], { blocks, rules, odata }: { blocks: Blocks; rules: Rules; odata: ODataServices }): void {
  const file = join(dataDir, "known-systems.json");
  const content = readJson(file) ?? {};
  if (!isObject(content) || !Object.values(content).every((entry) => isObject(entry) && typeof entry.url === "string" && isObject(entry.services))) throw new Error(`${file} is damaged`);
  const before = new Map(Object.entries(content as Record<string, Known>));
  const now = new Map(systems.map(({ alias, url, services }): [string, Known] =>
    [alias, { url: address(url), services: Object.fromEntries(services.map((service) => [service.name, address(service.url)])) }]));
  const isUsed = blocks.size > 0 || rules.list().length > 0 || odata.isUsed;
  const stop = (what: string): never => {
    throw new Error(`${what}. Blocks, permissions and OData switches belong to the name, not to the address. Check blocked-tools.json, rules.json and odata.json in ${dataDir}, then delete ${file} and start again.`);
  };

  // Without the list of known systems a new alias cannot be told from an old one
  if (!before.size && systems.every(({ alias }) => alias)) {
    const names = [...blocks.names(), ...rules.list().flatMap(({ tools }) => tools)];
    const lost = names.find((name) => !systems.some(({ alias }) => name.startsWith(`${alias}_`)));
    if (lost) throw new Error(`${lost} in blocked-tools.json or rules.json in ${dataDir} belongs to none of the systems. Put the alias of its system in front, such as ${systems[0]!.alias}_${lost}, or remove it, then start again.`);
  }

  const renamed: [string, string][] = [];
  if (isUsed) {
    const fresh = [...now].filter(([alias]) => !before.has(alias));
    for (const [alias, old] of before) {
      const current = now.get(alias);
      const label = alias ? `The alias ${alias}` : "The system without an alias";
      if (current) {
        if (current.url !== old.url && old.url) stop(`${label} has another address than before`);
        for (const [name, target] of Object.entries(old.services))
          if (current.services[name] !== undefined && current.services[name] !== target) stop(`The OData service ${name} of ${alias || "the system"} has another address than before`);
      } else if (fresh.length) {
        const same = fresh.find(([, entry]) => (old.url ? entry.url === old.url : Object.values(old.services).some((target) => Object.values(entry.services).includes(target))));
        if (same?.[0]) renamed.push([alias, same[0]]);
        else if (same || !old.removed) stop(`${label} is gone, and there is a new one`);
      }
    }
  }
  for (const [from, to] of renamed) {
    rules.rename(from, to);
    odata.rename(from, to);
    blocks.rename(from, to);
    console.log(`Blocks, permissions and OData switches moved from ${from || "the system without an alias"} to ${to}`);
  }

  const next = Object.fromEntries(now);
  // A system that comes back later must still be the same one. The services of a system stay known in the same way.
  for (const [alias, old] of before) {
    if (renamed.some(([from]) => from === alias)) continue;
    const current = next[alias];
    next[alias] = current ? { ...current, services: { ...old.services, ...current.services } } : { ...old, removed: true };
  }
  if (JSON.stringify(next) !== JSON.stringify(content)) writeJson(file, next);
}
