import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Blocks, isToolName } from "./blocks.ts";
import type { Config } from "./config.ts";
import { json, person, readBody, readText } from "./http.ts";
import { isObject } from "./json.ts";
import type { EdgeLog } from "./log.ts";
import type { AuthorizationServer, Session } from "./oauth.ts";
import type { SapSystem } from "./sap.ts";

const folder = fileURLToPath(new URL("../ui/dist/", import.meta.url));
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8", ".properties": "text/plain; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
};
const maxLogEntries = 2_000;

type Parts = { config: Config; oauth: AuthorizationServer; sap: SapSystem; log: EdgeLog; blocks: Blocks };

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
        return json(response, 200, [{
          name: config.sapUrl.pathname.split("/").filter(Boolean).at(-1) ?? "", system: config.sapUrl.host, client: config.sapUrl.searchParams.get("sap-client") ?? "",
          address: `${config.url}/mcp`, log: config.log, callsPerMinute: config.callsPerMinute, people: config.people.length,
        }]);
      case "GET /ui/api/log": {
        const days = Math.min(Math.max(Math.trunc(Number(url.searchParams.get("days"))) || 1, 1), 31);
        const entries = log.read(days);
        return json(response, 200, { entries: entries.slice(0, maxLogEntries), more: entries.length > maxLogEntries });
      }
      case "POST /ui/api/block":
        return this.#block(request, response, session);
      default:
        return json(response, 404, { error: "not_found" });
    }
  }

  async #block(request: IncomingMessage, response: ServerResponse, session: Session): Promise<void> {
    const { config, log, blocks } = this.#parts;
    if (request.headers.origin !== config.url || !/^application\/json\b/i.test(request.headers["content-type"] ?? ""))
      return json(response, 403, { error: "forbidden" });
    let wish: unknown;
    try {
      wish = JSON.parse((await readBody(request, 100_000)).toString("utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) return json(response, 400, { error: "invalid_request" });
      throw error;
    }
    if (!isObject(wish) || typeof wish.blocked !== "boolean" || !Array.isArray(wish.tools) || !wish.tools.every(isToolName))
      return json(response, 400, { error: "invalid_request" });
    const by = person(session.identity);
    for (const tool of wish.tools) {
      blocks.set(tool, wish.blocked ? by : undefined);
      log.write({ event: wish.blocked ? "block" : "unblock", outcome: "ok", person: by, tool });
    }
    return json(response, 200, {});
  }

  /** The tools that SAP offers to this person, and everything that is blocked */
  async #tools(session: Session): Promise<object> {
    const { blocks } = this.#parts;
    let listed: Record<string, unknown>[] = [];
    let problem: string | undefined;
    try {
      listed = await this.#fromSap(session);
    } catch (error) {
      problem = (error as Error).message;
    }
    const tools = listed.map((tool) => {
      const hints = isObject(tool.annotations) ? tool.annotations : {};
      const kind = hints.readOnlyHint === true ? "read" : hints.destructiveHint === false ? "write" : "destructive";
      return { name: String(tool.name), description: String(tool.description ?? ""), kind, listed: true };
    });
    const names = new Set(tools.map(({ name }) => name));
    const hidden = blocks.names().filter((name) => !names.has(name)).map((name) => ({ name, description: "", kind: "", listed: false }));
    return {
      tools: [...tools, ...hidden].map((tool) => {
        const block = blocks.get(tool.name);
        return { ...tool, blocked: block !== undefined, blockedBy: block?.by ?? "", blockedAt: block?.at ?? "" };
      }),
      ...(problem === undefined ? {} : { problem }),
    };
  }

  async #fromSap(session: Session): Promise<Record<string, unknown>[]> {
    const { oauth, sap } = this.#parts;
    const version = "2026-07-28";
    const message = {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientInfo": { name: "ai-bridge-edge-ui", version: "0.1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": version, "mcp-method": message.method };
    const answer = await sap.send(headers, Buffer.from(JSON.stringify(message)), await oauth.idToken(session)).catch((error: unknown) => {
      console.error("List of tools failed:", (error as Error).message);
      throw new Error("not reachable");
    });
    const content = await readText(answer, 10_000_000);
    if (answer.statusCode !== 200) throw new Error(`HTTP ${answer.statusCode}`);
    const body: unknown = JSON.parse(content);
    const tools = isObject(body) && isObject(body.result) ? body.result.tools : undefined;
    if (!Array.isArray(tools)) throw new Error("no MCP answer");
    return tools.filter(isObject);
  }
}
