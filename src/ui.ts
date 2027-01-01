import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Blocks, isToolName } from "./blocks.ts";
import type { Bridge } from "./bridge.ts";
import type { Config } from "./config.ts";
import { json, person, readBody } from "./http.ts";
import { isObject } from "./json.ts";
import type { EdgeLog } from "./log.ts";
import type { ODataServices } from "./odata.ts";
import type { AuthorizationServer, Session } from "./oauth.ts";
import type { People } from "./people.ts";
import { readRule, type Rules } from "./rules.ts";

const folder = fileURLToPath(new URL("../ui/dist/", import.meta.url));
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8", ".properties": "text/plain; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
};
const maxLogEntries = 2_000;
/** No change of the settings without a trace */
const noLog = (response: ServerResponse): void => json(response, 503, { error: "log_not_writable" });

type Parts = { config: Config; oauth: AuthorizationServer; bridge: Bridge; log: EdgeLog; blocks: Blocks; rules: Rules; odata: ODataServices; people: People };

/** Files and data of the web interface. Only for people in EDGE_ADMINS, the caller has checked that for the data. */
export class UserInterface {
  readonly #parts: Parts;

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  file(path: string, response: ServerResponse): void {
    let name: string;
    try {
      name = normalize(decodeURIComponent(path) || "index.html");
    } catch {
      name = "";
    }
    const file = join(folder, name.includes("\0") ? "" : name);
    const type = types[extname(file)];
    const info = type && file.startsWith(folder) ? statSync(file, { throwIfNoEntry: false }) : undefined;
    if (!type || !info?.isFile()) {
      const missing = name === "index.html";
      return json(response, 404, { error: "not_found", ...(missing ? { error_description: "The interface is not built, run: npm run build:ui" } : {}) });
    }
    response.setHeader("Content-Type", type);
    response.setHeader("Content-Length", info.size);
    response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (name.startsWith("resources")) response.setHeader("Cache-Control", "public, max-age=86400");
    createReadStream(file).on("error", () => response.destroy()).pipe(response);
  }

  async data(route: string, url: URL, request: IncomingMessage, response: ServerResponse, session: Session): Promise<void> {
    const { config, log } = this.#parts;
    switch (route) {
      case "GET /ui/api/me":
        return json(response, 200, { person: person(session.identity) });
      case "GET /ui/api/tools":
        return json(response, 200, await this.#tools(session));
      case "GET /ui/api/access":
        return json(response, 200, config.systems.map(({ alias, description, url: bridge, services }) => ({
          name: bridge?.pathname.split("/").filter(Boolean).at(-1) ?? "", alias, description, services: services.map(({ name }) => name),
          system: (bridge ?? services[0]!.url).host, client: (bridge ?? services[0]!.url).searchParams.get("sap-client") ?? "",
          address: `${config.url}/mcp`, log: config.log, callsPerMinute: config.callsPerMinute, people: config.people.length,
        })));
      case "GET /ui/api/log": {
        const days = Math.min(Math.max(Math.trunc(Number(url.searchParams.get("days"))) || 1, 1), 31);
        const entries = log.read(days, maxLogEntries + 1);
        return json(response, 200, { entries: entries.slice(0, maxLogEntries), more: entries.length > maxLogEntries });
      }
      case "POST /ui/api/block":
      case "POST /ui/api/odata":
      case "POST /ui/api/rule":
      case "POST /ui/api/rule/delete": {
        const wish = await this.#wish(request, response);
        if (!wish) return;
        const by = person(session.identity);
        if (route === "POST /ui/api/block") return this.#block(wish, response, by);
        if (route === "POST /ui/api/odata") return this.#switch(wish, response, by);
        return route === "POST /ui/api/rule" ? this.#saveRule(wish, response, by) : this.#deleteRule(wish, response, by);
      }
      case "GET /ui/api/odata":
        return json(response, 200, await this.#parts.odata.overview(await this.#parts.oauth.idToken(session), url.searchParams.has("fresh")));
      case "GET /ui/api/rules":
        return json(response, 200, this.#parts.rules.list().map((rule) => ({ ...rule, unknown: rule.people.filter((name) => !this.#parts.people.isKnown(name)) })));
      default:
        return json(response, 404, { error: "not_found" });
    }
  }

  /** What the interface wants to change. Only from its own pages, other sites cannot send these headers. */
  async #wish(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | undefined> {
    if (request.headers.origin !== this.#parts.config.url || !/^application\/json\b/i.test(request.headers["content-type"] ?? "")) {
      json(response, 403, { error: "forbidden" });
      return undefined;
    }
    const text = (await readBody(request, 200_000)).toString("utf8");
    try {
      const wish: unknown = JSON.parse(text);
      if (isObject(wish)) return wish;
    } catch {
      // the same answer as for a wish that is no object
    }
    json(response, 400, { error: "invalid_request" });
    return undefined;
  }

  #block(wish: Record<string, unknown>, response: ServerResponse, by: string): void {
    const { log, blocks } = this.#parts;
    if (typeof wish.blocked !== "boolean" || !Array.isArray(wish.tools) || !wish.tools.every(isToolName)) return json(response, 400, { error: "invalid_request" });
    for (const tool of wish.tools) {
      // Blocking has to work even without the log
      if (!log.write({ event: wish.blocked ? "block" : "unblock", outcome: "ok", person: by, tool }) && !wish.blocked) return noLog(response);
      blocks.set(tool, wish.blocked ? by : undefined);
    }
    json(response, 200, {});
  }

  #switch({ entities, read, write }: Record<string, unknown>, response: ServerResponse, by: string): void {
    const { log, odata } = this.#parts;
    if (typeof read !== "boolean" || typeof write !== "boolean" || !Array.isArray(entities)) return json(response, 400, { error: "invalid_request" });
    const valid = entities.filter((entry) => isObject(entry) && odata.knows(String(entry.service), String(entry.entity))) as { service: string; entity: string }[];
    if (!valid.length || valid.length < entities.length) return json(response, 400, { error: "invalid_request" });
    const isLogged = log.write({ event: "odata-switched", outcome: "ok", person: by, entities: valid.map(({ service, entity }) => `${service}/${entity}`), read, write });
    if (!isLogged && (read || write)) return noLog(response);
    for (const { service, entity } of valid) odata.set(service, entity, { read, write });
    json(response, 200, {});
  }

  #saveRule(wish: Record<string, unknown>, response: ServerResponse, by: string): void {
    const values = readRule(wish);
    if (!values || (wish.id !== undefined && typeof wish.id !== "string")) return json(response, 400, { error: "invalid_request" });
    const { rules, log } = this.#parts;
    if (wish.id !== undefined && !rules.has(wish.id)) return json(response, 404, { error: "not_found" });
    if (!log.write({ event: "rule-saved", outcome: "ok", person: by, rule: values })) return noLog(response);
    const saved = rules.save(values, wish.id)!;
    json(response, 200, saved);
  }

  #deleteRule(wish: Record<string, unknown>, response: ServerResponse, by: string): void {
    const { rules, log } = this.#parts;
    const old = rules.list().find(({ id }) => id === wish.id);
    if (old) {
      if (!log.write({ event: "rule-deleted", outcome: "ok", person: by, rule: { name: old.name, people: old.people, tools: old.tools } })) return noLog(response);
      rules.delete(old.id);
    }
    json(response, 200, {});
  }

  /** The tools that SAP offers to this person, and everything that is blocked */
  async #tools(session: Session): Promise<object> {
    const { blocks, oauth, bridge, odata, config } = this.#parts;
    const { tools: fromSap, problems } = await oauth.idToken(session).then(async (idToken) => {
      const [fromBridge, fromServices] = await Promise.all([bridge.listTools(idToken), odata.list(idToken, () => true)]);
      const own = fromBridge.tools.filter(({ name }) => !odata.owns(name));
      return { tools: [...own, ...fromServices.tools], problems: [...fromBridge.problems, ...fromServices.problems] };
    }, (error: unknown) => {
      console.error("Renewal failed:", (error as Error).message);
      return { tools: [], problems: ["Identity provider"] };
    });
    const tools = fromSap.map((tool) => {
      const hints = isObject(tool.annotations) ? tool.annotations : {};
      const kind = hints.readOnlyHint === true ? "read" : hints.destructiveHint === false ? "write" : "destructive";
      return { name: String(tool.name), description: String(tool.description ?? ""), kind, listed: true, log: odata.owns(tool.name) ? config.log : bridge.knownLogSetting(tool.name).level ?? config.log };
    });
    const names = new Set(tools.map(({ name }) => name));
    const hidden = blocks.names().filter((name) => !names.has(name)).map((name) => ({ name, description: "", kind: "", listed: false, log: "" }));
    return {
      tools: [...tools, ...hidden].map((tool) => {
        const block = blocks.get(tool.name);
        return { ...tool, blocked: block !== undefined, blockedBy: block?.by ?? "", blockedAt: block?.at ?? "" };
      }),
      ...(problems.length ? { problem: problems.join(", ") } : {}),
    };
  }
}
