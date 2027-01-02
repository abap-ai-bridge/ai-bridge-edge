import type { IncomingHttpHeaders } from "node:http";
import { isToolName } from "./blocks.ts";
import { capabilities, lists, reads, renamed, split, withPage, type Name } from "./content.ts";
import { readText } from "./http.ts";
import { isObject, parseExact } from "./json.ts";
import { actionOf } from "./questions.ts";
import type { SapSystem } from "./sap.ts";

export type Answer = { status: number; body?: string; outcome: "ok" | "refused" | "error" | "question" | "started"; reason?: string; /** not worth a line in the log */ isRoutine?: boolean };
export type Tool = Record<string, unknown> & { name: string };
/** How SAP wants a tool to be logged at the edge. Without level SAP says nothing, `known` is false if the tool was not in the list. */
export type LogSetting = { known: boolean; level?: "full" | "short" | "none"; reads?: boolean };
/** What the rules let through: tools by name, everything else by system */
export type Allowed = { tool: (name: string) => boolean; system: (alias: string) => boolean };
type Message = Record<string, unknown>;
/** isUnclear: the message may have arrived, but there is no usable answer */
type Reply = { system: SapSystem; message?: Message; answer: Answer; isUnclear?: boolean };

// With these there was no connection, so nothing can have happened
const notConnected = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"];

const versions = ["2026-07-28", "2025-11-25", "2025-06-18"];
const maxAnswer = 20_000_000;
// One system that does not answer must not hold up the tools of the others
const listTimeoutMs = 10_000;
const logSettingMs = 5 * 60_000;
const logMember = "io.github.abap-ai-bridge/log"; // set by ZCL_AIB_MCP_PROTOCOL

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
  readonly #logSettings = new Map<string, LogSetting & { at: number }>();
  #asked = 0;

  constructor(systems: SapSystem[]) {
    this.systems = systems;
    this.#bridged = systems.filter(({ url }) => url);
  }

  async call(headers: IncomingHttpHeaders, message: Message, idToken: string): Promise<Answer> {
    const params = isObject(message.params) ? message.params : {};
    const target = typeof params.name === "string" ? this.#target("name", params.name) : undefined;
    if (!target) return { status: 200, outcome: "refused", reason: "unknown tool", body: errorBody(message.id, -32602, "Unknown tool") };
    const { system, name } = target;
    const own = { ...message, params: { ...params, name } };
    const { answer, message: content, isUnclear } = await this.#send(system, { ...headers, ...(headers["mcp-name"] === undefined ? {} : { "mcp-name": name }) }, own, idToken);
    if (isUnclear) {
      // As a result of the tool, so that the model reads it and does not just try again
      const modern = isObject(params._meta) && params._meta["io.modelcontextprotocol/protocolVersion"] !== undefined;
      const text = "There was no usable answer from SAP. It is not known whether the call was carried out. Check that before you repeat a change.";
      const result = { ...(modern ? { resultType: "complete" } : {}), content: [{ type: "text", text }], isError: true };
      return { ...answer, status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) };
    }
    const result = isObject(content?.result) ? content.result : {};
    if (result.resultType === "task")
      return { ...answer, body: JSON.stringify({ ...content, result: renamed(result, system.alias) }), outcome: "started", reason: "runs in the background in SAP" };
    if (result.resultType === "input_required") return { ...answer, outcome: "question" };
    if (result.isError !== true) return answer;
    const action = actionOf(params);
    return action === "decline" || action === "cancel" ? { ...answer, outcome: "refused", reason: "the person did not agree" } : { ...answer, outcome: "error", reason: "the tool reported an error" };
  }

  /** One skill, page or prompt of one system */
  async read(headers: IncomingHttpHeaders, message: Message, idToken: string, allowed: Allowed): Promise<Answer> {
    const params = isObject(message.params) ? message.params : {};
    const kind = reads[String(message.method)]!;
    const value = params[kind];
    const target = typeof value === "string" ? this.#target(kind, value) : undefined;
    if (!target || !allowed.system(target.system.alias)) {
      const reason = target ? "no tool of this system in the rules of the person" : "unknown address";
      return { status: 200, outcome: "refused", reason, body: errorBody(message.id, -32602, kind === "taskId" ? "Unknown task" : "Unknown resource") };
    }
    const { system, name } = target;
    const own = { ...message, params: { ...params, [kind]: name } };
    const { answer, message: content } = await this.#send(system, { ...headers, ...(headers["mcp-name"] === undefined ? {} : { "mcp-name": name }) }, own, idToken);
    if (!isObject(content?.result)) return isObject(content?.error) ? { ...answer, outcome: "error", reason: "SAP refused it" } : answer;
    // Clients ask every few seconds
    const isRoutine = message.method === "tasks/get" && content.result.status === "working";
    return { ...answer, body: JSON.stringify({ ...content, result: renamed(content.result, system.alias) }), ...(isRoutine ? { isRoutine } : {}) };
  }

  /** initialize, server/discover, the lists and everything that SAP answers itself */
  async all(headers: IncomingHttpHeaders, message: Message, idToken: string, allowed: Allowed, more?: { tools: Tool[]; problems: string[] }): Promise<Answer> {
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
    const isList = lists.some((name) => Array.isArray(result[name]));
    for (const name of lists) {
      if (!Array.isArray(result[name])) continue;
      if (name === "tools") result.tools = good.flatMap((reply) => this.#tools(reply)).filter((tool) => allowed.tool(tool.name)).concat(more?.tools ?? []);
      else result[name] = good.filter(({ system }) => allowed.system(system.alias)).flatMap(({ system, message }) => {
        const own = renamed(message!.result as Message, system.alias)[name];
        return Array.isArray(own) ? own : [];
      });
    }
    if (isObject(result.capabilities)) result.capabilities = capabilities(good.map((reply) => (reply.message!.result as Message).capabilities));
    const instructions = this.#instructions(good);
    if (instructions && !isList) result.instructions = instructions;
    return {
      status: 200, outcome: "ok", body: JSON.stringify({ ...first.message, result }), ...(problems.length ? { reason: problems.join("; ") } : {}),
    };
  }

  /** From the last list. Lists come with the calls of all people, the setting is the same for everyone. */
  knownLogSetting(tool: string): LogSetting {
    return this.#logSettings.get(tool) ?? { known: false };
  }

  /** Asks SAP again after some minutes, so that a change there reaches the edge without a restart */
  async logSetting(tool: string, idToken: string): Promise<LogSetting> {
    const now = Date.now();
    const known = this.#logSettings.get(tool);
    const isOld = !known || now - known.at > logSettingMs;
    // Once a minute is enough for tools that are in no list
    if (isOld && (known || now - this.#asked > 60_000)) {
      this.#asked = now;
      await this.listTools(idToken, listTimeoutMs);
    }
    return this.knownLogSetting(tool);
  }

  /** The tools for the web interface, with the systems that did not answer */
  async listTools(idToken: string, timeoutMs?: number): Promise<{ tools: Tool[]; problems: string[] }> {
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
    const replies = await this.#ask(headers, message, idToken, timeoutMs);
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
    const method = String(message.method);
    const result = Object.hasOwn(results, method) ? results[method] : undefined;
    if (!result) return { status: 404, outcome: "error", reason: "unknown method", body: errorBody(message.id, -32601, "Method not found") };
    const modern = asked === undefined ? {} : { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } };
    return { status: 200, outcome: "ok", body: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ...modern, ...result } }) };
  }

  #target(kind: Name, value: string): { system: SapSystem; name: string } | undefined {
    const [only] = this.#bridged;
    if (only && !only.alias) return { system: only, name: value };
    const parts = split(kind, value); // an alias has no underscore
    const system = parts && this.#bridged.find(({ alias }) => alias === parts.alias);
    return system ? { system, name: parts.own } : undefined;
  }

  #tools({ system, message }: Reply): Tool[] {
    const list = (message!.result as Message).tools;
    const tools = (Array.isArray(list) ? list : []).filter((tool): tool is Tool => isObject(tool) && isToolName(tool.name));
    for (const tool of tools) {
      const level = isObject(tool._meta) ? tool._meta[logMember] : undefined;
      this.#logSettings.set(system.alias ? `${system.alias}_${tool.name}` : tool.name, {
        known: true, at: Date.now(), reads: isObject(tool.annotations) && tool.annotations.readOnlyHint === true,
        ...(level === "full" || level === "short" || level === "none" ? { level } : {}),
      });
    }
    return tools.map((tool) => !system.alias ? tool : {
      ...tool, name: `${system.alias}_${tool.name}`, description: `[${system.label}] ${String(tool.description ?? "")}`.trimEnd(),
      ...("_meta" in tool ? { _meta: withPage(tool._meta, system.alias) } : {}),
      ...(typeof tool.title === "string" ? { title: `${tool.title} (${system.alias})` } : {}),
    });
  }

  #instructions(replies: Pick<Reply, "system" | "message">[]): string {
    const silent = this.systems.filter((system) => system.alias && !replies.some((reply) => reply.system === system)).map((system) => ({ system, message: { result: {} } }));
    const texts = [...replies, ...silent].map(({ system, message }) => {
      const own = (message!.result as Message).instructions;
      const text = typeof own === "string" ? own : "";
      return system.alias ? `Tools starting with "${system.alias}_" run in ${system.label}. Skills from there name these tools without "${system.alias}_". ${text}`.trimEnd() : text;
    });
    if (this.systems.length > 1) texts.unshift("This server connects several SAP systems. The same tool can exist in more than one of them: choose the system that fits the request, and ask if it is not clear.");
    return texts.filter(Boolean).join("\n\n");
  }

  #ask(headers: IncomingHttpHeaders, message: Message, idToken: string, timeoutMs = this.systems.length > 1 ? listTimeoutMs : undefined): Promise<Reply[]> {
    return Promise.all(this.#bridged.map((system) => this.#send(system, headers, message, idToken, timeoutMs)));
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
      const code = (error as NodeJS.ErrnoException).code ?? "";
      const isSure = notConnected.includes(code) || /^(ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO)/.test(code);
      return isSure ? failed(502, "error", "not reachable", "The SAP system is not reachable") : { ...failed(502, "error", "no answer", "The SAP system did not answer"), isUnclear: true };
    }
    // Not 401: a new sign-in at the edge would not help, and clients would ask for it again and again
    if (status === 401) return failed(403, "refused", "SAP did not accept the person", "SAP did not accept this sign-in. Is the account assigned to an SAP user?");
    if (status === 403) return failed(403, "refused", "no authorization in SAP", "The SAP user is not allowed to use this server");
    if (status === 202) return { system, answer: { status, outcome: "ok" } };
    const content = /^application\/json\b/i.test(type) ? parseExact(body) : undefined;
    // SAP answers with an HTML page if the service is missing or has failed
    if (!isObject(content)) return { ...failed(502, "error", "SAP sent no MCP answer", `SAP sent no MCP answer (HTTP ${status})`), isUnclear: status >= 500 || status < 300 };
    return { system, message: content, answer: { status, body, outcome: status < 400 ? "ok" : "error" } };
  }
}
