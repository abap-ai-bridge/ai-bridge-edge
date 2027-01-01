import type { IncomingHttpHeaders } from "node:http";
import { isToolName } from "./blocks.ts";
import { readText } from "./http.ts";
import { isObject, parseExact } from "./json.ts";
import type { SapSystem } from "./sap.ts";

export type Answer = { status: number; body?: string; outcome: "ok" | "refused" | "error"; reason?: string };
export type Tool = Record<string, unknown> & { name: string };
type Message = Record<string, unknown>;
type Reply = { system: SapSystem; message?: Message; answer: Answer };

const versions = ["2026-07-28", "2025-11-25", "2025-06-18"];
const maxAnswer = 20_000_000;
// One system that does not answer must not hold up the tools of the others
const listTimeoutMs = 10_000;

export const errorBody = (id: unknown, code: number, message: string): string =>
  JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), error: { code, message } });

/**
 * One MCP server made of all connected systems. A tool call goes to one system, everything else to all of them,
 * and the answers become one. Two systems can offer the same tools: the alias in front of the name tells them apart.
 */
export class Bridge {
  readonly systems: SapSystem[];
  /** The systems with the ABAP AI Bridge */
  readonly #bridged: SapSystem[];

  constructor(systems: SapSystem[]) {
    this.systems = systems;
    this.#bridged = systems.filter(({ url }) => url);
  }

  async call(headers: IncomingHttpHeaders, message: Message, idToken: string): Promise<Answer> {
    const params = isObject(message.params) ? message.params : {};
    const target = typeof params.name === "string" ? this.#find(params.name) : undefined;
    if (!target) return { status: 200, outcome: "refused", reason: "unknown tool", body: errorBody(message.id, -32602, "Unknown tool") };
    const { system, name } = target;
    const own = { ...message, params: { ...params, name } };
    return (await this.#send(system, { ...headers, ...(headers["mcp-name"] === undefined ? {} : { "mcp-name": name }) }, own, idToken)).answer;
  }

  /** initialize, server/discover, tools/list and everything that SAP answers itself */
  async all(headers: IncomingHttpHeaders, message: Message, idToken: string, allowed: (tool: string) => boolean, more?: { tools: Tool[]; problems: string[] }): Promise<Answer> {
    if (message.id === undefined) return { status: 202, outcome: "ok" }; // a notification, SAP does nothing with it
    const replies = await this.#ask(headers, message, idToken);
    const good = replies.filter((reply) => isObject(reply.message?.result));
    const [first] = good;
    const problemsOfMore = more?.problems ?? [];
    if (!first) {
      // Without OData services there is nothing left to offer, and the client should see why
      if (replies[0] && !more) return replies[0].answer;
      const own = this.#own(message, more?.tools ?? []);
      const reasons = [...replies.map(({ system, answer }) => `${system.alias}: ${answer.reason ?? `HTTP ${answer.status}`}`), ...problemsOfMore];
      return { ...own, ...(reasons.length ? { reason: reasons.join("; ") } : {}) };
    }
    const problems = replies.filter((reply) => !good.includes(reply)).map(({ system, answer }) => `${system.alias}: ${answer.reason ?? `HTTP ${answer.status}`}`).concat(problemsOfMore);
    const result = { ...(first.message!.result as Message) };
    if (Array.isArray(result.tools)) result.tools = good.flatMap((reply) => this.#tools(reply)).filter(({ name }) => allowed(name)).concat(more?.tools ?? []);
    const instructions = this.#instructions(good);
    if (instructions && !("tools" in result)) result.instructions = instructions;
    return {
      status: 200, outcome: "ok", body: JSON.stringify({ ...first.message, result }), ...(problems.length ? { reason: problems.join("; ") } : {}),
    };
  }

  /** The tools for the web interface, with the systems that did not answer */
  async listTools(idToken: string): Promise<{ tools: Tool[]; problems: string[] }> {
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
    const replies = await this.#ask(headers, message, idToken);
    const failed = replies.filter((reply) => !isObject(reply.message?.result));
    return {
      tools: replies.filter((reply) => !failed.includes(reply)).flatMap((reply) => this.#tools(reply)),
      problems: failed.map(({ system, answer }) => `${system.alias || system.url!.host}: ${answer.reason ?? `HTTP ${answer.status}`}`),
    };
  }

  /** What an ABAP AI Bridge would answer, for systems that have only OData services */
  #own(message: Message, tools: Tool[]): Answer {
    const params = isObject(message.params) ? message.params : {};
    const asked = isObject(params._meta) ? params._meta["io.modelcontextprotocol/protocolVersion"] : undefined;
    const serverInfo = { name: "abap-ai-bridge-edge", version: "0.1.0" };
    const instructions = this.#instructions([]);
    const results: Record<string, object> = {
      initialize: {
        protocolVersion: params.protocolVersion === "2025-06-18" ? "2025-06-18" : "2025-11-25", capabilities: { tools: {} }, serverInfo, ...(instructions ? { instructions } : {}),
      },
      "server/discover": { supportedVersions: versions, capabilities: { tools: {} }, ttlMs: 3_600_000, cacheScope: "private", ...(instructions ? { instructions } : {}) },
      "tools/list": { tools, ttlMs: 60_000, cacheScope: "private" },
      ping: {},
    };
    if (asked !== undefined && asked !== versions[0]) {
      const error = { code: -32022, message: "Unsupported protocol version", data: { supported: versions, requested: asked } };
      return { status: 400, outcome: "error", reason: "unsupported version", body: JSON.stringify({ jsonrpc: "2.0", id: message.id, error }) };
    }
    const result = results[String(message.method)];
    if (!result) return { status: 404, outcome: "error", reason: "unknown method", body: errorBody(message.id, -32601, "Method not found") };
    const modern = asked === undefined ? {} : { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } };
    return { status: 200, outcome: "ok", body: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ...modern, ...result } }) };
  }

  #find(tool: string): { system: SapSystem; name: string } | undefined {
    const [only] = this.#bridged;
    if (only && !only.alias) return { system: only, name: tool };
    const end = tool.indexOf("_"); // an alias has no underscore
    const system = this.#bridged.find(({ alias }) => alias === tool.slice(0, end));
    return system && end > 0 ? { system, name: tool.slice(end + 1) } : undefined;
  }

  #tools({ system, message }: Reply): Tool[] {
    const list = (message!.result as Message).tools;
    return (Array.isArray(list) ? list : []).filter((tool): tool is Tool => isObject(tool) && isToolName(tool.name)).map((tool) => !system.alias ? tool : {
      ...tool, name: `${system.alias}_${tool.name}`, description: `[${system.label}] ${String(tool.description ?? "")}`.trimEnd(),
      ...(typeof tool.title === "string" ? { title: `${tool.title} (${system.alias})` } : {}),
    });
  }

  #instructions(replies: Pick<Reply, "system" | "message">[]): string {
    const silent = this.systems.filter((system) => system.alias && !replies.some((reply) => reply.system === system)).map((system) => ({ system, message: { result: {} } }));
    const texts = [...replies, ...silent].map(({ system, message }) => {
      const own = (message!.result as Message).instructions;
      const text = typeof own === "string" ? own : "";
      return system.alias ? `Tools starting with "${system.alias}_" run in ${system.label}. ${text}`.trimEnd() : text;
    });
    if (this.systems.length > 1) texts.unshift("This server connects several SAP systems. The same tool can exist in more than one of them: choose the system that fits the request, and ask if it is not clear.");
    return texts.filter(Boolean).join("\n\n");
  }

  #ask(headers: IncomingHttpHeaders, message: Message, idToken: string): Promise<Reply[]> {
    return Promise.all(this.#bridged.map((system) => this.#send(system, headers, message, idToken, this.systems.length > 1 ? listTimeoutMs : undefined)));
  }

  async #send(system: SapSystem, headers: IncomingHttpHeaders, message: Message, idToken: string, timeoutMs?: number): Promise<Reply> {
    const failed = (status: number, outcome: "refused" | "error", reason: string, text: string): Reply =>
      ({ system, answer: { status, outcome, reason, body: errorBody(message.id, -32000, text) } });
    let status: number;
    let type: string;
    let body: string;
    try {
      const response = await system.send(headers, Buffer.from(JSON.stringify(message)), idToken, timeoutMs);
      status = response.statusCode ?? 502;
      type = response.headers["content-type"] ?? "";
      body = await readText(response, maxAnswer);
    } catch (error) {
      console.error(`Call failed${system.alias ? ` (${system.alias})` : ""}:`, (error as Error).message);
      return failed(502, "error", "not reachable", "The SAP system is not reachable");
    }
    // Not 401: a new sign-in at the edge would not help, and clients would ask for it again and again
    if (status === 401) return failed(403, "refused", "SAP did not accept the person", "SAP did not accept this sign-in. Is the account assigned to an SAP user?");
    if (status === 403) return failed(403, "refused", "no authorization in SAP", "The SAP user is not allowed to use this server");
    if (status === 202) return { system, answer: { status, outcome: "ok" } };
    const content = /^application\/json\b/i.test(type) ? parseExact(body) : undefined;
    // SAP answers with an HTML page if the service is missing or has failed
    if (!isObject(content)) return failed(502, "error", "SAP sent no MCP answer", `SAP sent no MCP answer (HTTP ${status})`);
    return { system, message: content, answer: { status, body, outcome: status < 400 ? "ok" : "error" } };
  }
}
