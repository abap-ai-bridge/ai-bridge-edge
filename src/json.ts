export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Finds `{"name": 1, "name": 2}` in valid JSON. JavaScript takes the last value and SAP the first one,
 * so the edge would check and log something else than SAP runs.
 */
export function hasDuplicateNames(json: string): boolean {
  const open: (Set<string> | undefined)[] = []; // names per open object, undefined for a list
  for (const match of json.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]/gs)) {
    const [token, text, colon] = match;
    if (token === "{") open.push(new Set());
    else if (token === "[") open.push(undefined);
    else if (token === "}" || token === "]") open.pop();
    else if (text && colon) {
      const names = open.at(-1);
      const name = JSON.parse(text) as string;
      if (names?.has(name)) return true;
      names?.add(name);
    }
  }
  return false;
}

type Source = { source?: string };
const rawJson = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;

/** Like JSON.parse, but numbers keep all their digits when the value becomes text again. undefined: no valid JSON */
export function parseExact(text: string): unknown {
  const reviver = (_name: string, value: unknown, context?: Source): unknown =>
    typeof value === "number" && context?.source !== undefined ? rawJson(context.source) : value;
  try {
    return JSON.parse(text, reviver as (name: string, value: unknown) => unknown);
  } catch {
    return undefined;
  }
}
