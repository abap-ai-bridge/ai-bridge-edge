import { isObject } from "./json.ts";

type Values = Record<string, unknown>;

/** These lists of several systems become one */
export const lists = ["tools", "skills", "resources", "resourceTemplates", "prompts"] as const;

/** Methods about one thing of one system, and the parameter that names it */
export const reads: Record<string, Name> = {
  "resources/read": "uri", "skills/get": "uri", "prompts/get": "name", "tasks/get": "taskId", "tasks/update": "taskId", "tasks/cancel": "taskId",
};
export type Name = "uri" | "name" | "taskId";

/** skill://EWM/check-orders/SKILL.md: the alias comes first, because the name of a skill must stay the last folder */
const withAlias = (uri: unknown, alias: string): unknown => typeof uri === "string" ? uri.replace("://", `://${alias}/`) : uri;

/** Which system is meant, and the name there. Without an alias there is only one system. */
export function split(kind: Name, value: string): { alias: string; own: string } | undefined {
  const match = kind === "uri" ? /^([a-z][a-z0-9+.-]*:\/\/)([^/]+)\/(.+)$/s.exec(value) : /^()([^_]+)_(.+)$/s.exec(value);
  return match ? { alias: match[2]!, own: match[1]! + match[3]! } : undefined;
}

/**
 * Puts the alias into every address and name of an answer. Texts stay as they are: clients compare the text of a skill
 * with its digest and its header with the list, so they would refuse a changed one.
 */
export function renamed(result: Values, alias: string): Values {
  if (!alias) return result;
  const address = (value: unknown): unknown => isObject(value) && "uri" in value ? { ...value, uri: withAlias(value.uri, alias) } : value;
  const skill = (value: unknown): unknown => {
    const own = address(value);
    return isObject(own) && Array.isArray(own.resources) ? { ...own, resources: own.resources.map(address) } : own;
  };
  const change: Record<string, (value: unknown) => unknown> = {
    skills: (value) => Array.isArray(value) ? value.map(skill) : value,
    skill,
    resources: (value) => Array.isArray(value) ? value.map(address) : value,
    taskId: (value) => typeof value === "string" ? `${alias}_${value}` : value,
    contents: (value) => Array.isArray(value) ? value.map(address) : value,
    resourceTemplates: (value) => Array.isArray(value) ? value.map((entry) => isObject(entry) ? { ...entry, uriTemplate: withAlias(entry.uriTemplate, alias) } : entry) : value,
    prompts: (value) => Array.isArray(value) ? value.map((entry) => isObject(entry) ? { ...entry, name: `${alias}_${String(entry.name)}` } : entry) : value,
  };
  return Object.fromEntries(Object.entries(result).map(([name, value]) => [name, Object.hasOwn(change, name) ? change[name]!(value) : value]));
}

/** The page that shows the result of a tool, `_meta.ui.resourceUri` */
export function withPage(meta: unknown, alias: string): unknown {
  if (!isObject(meta) || !isObject(meta.ui)) return meta;
  return { ...meta, ui: { ...meta.ui, resourceUri: withAlias(meta.ui.resourceUri, alias) } };
}

/** What at least one system can do. An older ABAP AI Bridge knows only tools. */
export function capabilities(all: unknown[]): Values {
  const result: Values = {};
  for (const own of all.filter(isObject))
    for (const [name, value] of Object.entries(own))
      result[name] = isObject(result[name]) && isObject(value) ? { ...value, ...result[name] } : result[name] ?? value;
  return result;
}
