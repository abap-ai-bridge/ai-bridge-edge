import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { Blocks, isToolName } from "./blocks.ts";
import { Bridge, errorBody, type Answer } from "./bridge.ts";
import { reads } from "./content.ts";
import { isLoopback, type Config } from "./config.ts";
import { json, person, readBody, TooLarge } from "./http.ts";
import { hasDuplicateNames, isObject, parseExact } from "./json.ts";
import { checkSystems } from "./known-systems.ts";
import { Limiter, networkOf, News } from "./limiter.ts";
import { EdgeLog, type LogEntry } from "./log.ts";
import { AuthorizationServer, OAuthError } from "./oauth.ts";
import { ODataServices } from "./odata.ts";
import { People } from "./people.ts";
import { IdentityProvider, SignInExpired } from "./oidc.ts";
import { consentPage, errorPage, signedOutPage } from "./pages.ts";
import { Rules } from "./rules.ts";
import { SapSystem } from "./sap.ts";
import { randomToken } from "./store.ts";
import { UserInterface } from "./ui.ts";

const maxMcpBody = 262_144; // the same as in SAP
// Anything else would reach SAP without a check of the rules, also what a later version of SAP may know
const methods = [
  "initialize", "server/discover", "ping", "tools/list", "tools/call",
  "skills/list", "resources/list", "resources/templates/list", "prompts/list", ...Object.keys(reads),
];
const maxFormBody = 16_384;
const openPerMinute = 120; // requests without a sign-in, per address

type Call = { message: Record<string, unknown>; id?: string | number; method: string; tool?: string; /** the skill, page, prompt or task */ target?: string; arguments?: unknown; trace?: string };

export function createEdge(config: Config): Server {
  const people = new People(config.dataDir);
  const oauth = new AuthorizationServer(config, new IdentityProvider(config), people);
  const systems = config.systems.map((system) => ({ system: new SapSystem(system, config.sapTimeoutMs), services: system.services }));
  const bridge = new Bridge(systems.map(({ system }) => system));
  const odata = new ODataServices(systems, config.dataDir);
  const limiter = new Limiter(config.callsPerMinute);
  const openLimiter = new Limiter(openPerMinute);
  const news = new News();
  let proxySeen = false;
  const log = new EdgeLog(config.dataDir, config.logDays);
  const blocks = new Blocks(config.dataDir);
  const rules = new Rules(config.dataDir);
  checkSystems(config.dataDir, config.systems, { blocks, rules, odata });
  const ui = config.admins.length ? new UserInterface({ config, oauth, bridge, log, blocks, rules, odata, people }) : undefined;
  const stopFile = join(config.dataDir, "STOP");
  const secure = config.url.startsWith("https:");
  const cookieName = secure ? "__Host-edge-sign-in" : "edge-sign-in";
  const uiCookieName = secure ? "__Host-edge-ui" : "edge-ui";
  const cookie = (name: string, value: string, seconds: number): string =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? "; Secure" : ""}`;

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (secure) response.setHeader("Strict-Transport-Security", "max-age=31536000");
    if (!URL.canParse(request.url ?? "/", config.url)) return json(response, 400, { error: "invalid_request" });
    const url = new URL(request.url ?? "/", config.url);
    if (!config.behindProxy && !proxySeen && request.headers["x-forwarded-for"] !== undefined) {
      proxySeen = true;
      console.warn("A request came with X-Forwarded-For. If there is a reverse proxy in front, set EDGE_BEHIND_PROXY=yes, otherwise all people share one limit.");
    }
    const route = `${request.method} ${url.pathname}`;
    const stopped = existsSync(stopFile);

    if (route === "GET /health") return json(response, stopped ? 503 : 200, { status: stopped ? "stopped" : "ok" });
    if (stopped) {
      if (url.pathname === "/mcp" && news.is("stopped")) log.write({ event: "call", outcome: "refused", reason: "stopped" });
      return json(response, 503, { error: "stopped", error_description: "The edge is switched off by its operator" });
    }
    if (url.pathname === "/mcp") return mcp(request, response);

    const isOpen = ["/authorize", "/consent", "/callback", "/token"].includes(url.pathname) || (url.pathname === "/ui/" && !oauth.uiSession(readCookie(request, uiCookieName)));
    const wait = isOpen ? openLimiter.take(source(request, config.behindProxy)) : 0;
    if (wait) {
      response.setHeader("Retry-After", wait);
      return json(response, 429, { error: "temporarily_unavailable", error_description: `Too many requests, try again in ${wait} seconds` });
    }

    if (ui && (url.pathname === "/ui" || url.pathname.startsWith("/ui/"))) return webInterface(ui, route, url, request, response);

    switch (route) {
      case "GET /.well-known/oauth-protected-resource":
      case "GET /.well-known/oauth-protected-resource/mcp":
        return json(response, 200, oauth.resourceMetadata());
      case "GET /.well-known/oauth-authorization-server":
        return json(response, 200, oauth.serverMetadata());
      case "GET /authorize":
      case "POST /consent":
      case "GET /callback":
        return browserStep(route, url, request, response);
      case "POST /token":
        return token(request, response);
      default:
        return json(response, 404, { error: "not_found" });
    }
  };

  async function webInterface(ui: UserInterface, route: string, url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const token = readCookie(request, uiCookieName);
    const session = oauth.uiSession(token);
    if (url.pathname.startsWith("/ui/api/"))
      return session ? ui.data(route, url, request, response, session) : json(response, 401, { error: "unauthorized" });
    if (route === "GET /ui/refused") return html(response, 403, errorPage(request.headers["accept-language"], "EDGE_ADMINS"));
    if (route === "GET /ui/sign-out") {
      oauth.endUi(token);
      response.setHeader("Set-Cookie", cookie(uiCookieName, "", 0));
      return html(response, 200, signedOutPage(request.headers["accept-language"]));
    }
    if (request.method !== "GET") return json(response, 404, { error: "not_found" });
    if (url.pathname === "/ui") return redirect(response, `${config.url}/ui/`);
    if (url.pathname === "/ui/" && !session) {
      const own = readCookie(request, cookieName) || randomToken();
      response.setHeader("Set-Cookie", cookie(cookieName, own, 3600));
      try {
        return redirect(response, await oauth.startUi(own));
      } catch (error) {
        console.error("Sign-in failed:", (error as Error).message);
        return html(response, 502, errorPage(request.headers["accept-language"], "Identity provider"));
      }
    }
    return ui.file(url.pathname.slice("/ui/".length), response);
  }

  async function browserStep(route: string, url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const accept = request.headers["accept-language"];
    // No form-action here: browsers would apply it to every redirect after the form, up to the client
    response.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    response.setHeader("Referrer-Policy", "no-referrer");
    const browser = readCookie(request, cookieName);
    try {
      if (route === "GET /authorize") {
        const own = browser || randomToken();
        const { id, client, redirectHost } = oauth.start(url.searchParams, own);
        response.setHeader("Set-Cookie", cookie(cookieName, own, 3600));
        const local = isLoopback(new URL(`http://${redirectHost}`));
        return html(response, 200, consentPage(accept, { id, client: client.name, redirectHost, local }));
      }
      if (route === "POST /consent") {
        const form = new URLSearchParams((await readBody(request, maxFormBody)).toString("utf8"));
        const id = form.get("id") ?? "";
        return redirect(response, form.get("answer") === "yes" ? await oauth.confirm(id, browser) : oauth.cancel(id, browser));
      }
      const { location, session, uiToken, refused } = await oauth.finish(url.searchParams, browser);
      if (session) log.write({ event: "sign-in", outcome: "ok", person: person(session.identity), client: session.client.name });
      else if (refused) {
        if (news.is(`refused ${refused.subject}`)) log.write({ event: "sign-in", outcome: "refused", reason: "not on the list of people", person: person(refused) });
      } else if (news.is("cancelled")) log.write({ event: "sign-in", outcome: "refused", reason: "cancelled" });
      if (uiToken) response.setHeader("Set-Cookie", cookie(uiCookieName, uiToken, 8 * 3600));
      return redirect(response, location);
    } catch (error) {
      if (error instanceof TooLarge) throw error;
      if (!(error instanceof OAuthError)) {
        if (news.is("provider")) {
          console.error("Sign-in failed:", (error as Error).message);
          log.write({ event: "sign-in", outcome: "error", reason: "identity provider" });
        }
        return html(response, 502, errorPage(accept, "Identity provider"));
      }
      return html(response, 400, errorPage(accept, error.message));
    }
  }

  async function token(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers["content-type"] ?? ""))
      return json(response, 400, { error: "invalid_request", error_description: "Form data expected" });
    const form = new URLSearchParams((await readBody(request, maxFormBody)).toString("utf8"));
    try {
      return json(response, 200, oauth.token(form));
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error;
      return json(response, 400, { error: error.code, error_description: error.message });
    }
  }

  async function mcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const started = Date.now();
    const { origin } = request.headers;
    if (origin !== undefined && origin !== config.url) return json(response, 403, { error: "forbidden_origin" });

    const bearer = /^Bearer ([\w-]{43})$/i.exec(request.headers.authorization ?? "")?.[1];
    const session = bearer ? oauth.session(bearer) : undefined;
    if (!session) {
      const hasToken = request.headers.authorization !== undefined;
      if (hasToken && news.is(`token ${source(request, config.behindProxy)}`)) log.write({ event: "call", outcome: "refused", reason: "no valid token" });
      return signInNeeded(response, hasToken);
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      return json(response, 405, { error: "method_not_allowed" });
    }

    const body = await readBody(request, maxMcpBody);
    const call = readCall(body);
    if (!call) return rpcError(response, 400, undefined, -32600, "Invalid request");

    const ofBridge = call.tool !== undefined && !odata.owns(call.tool);
    const write = (entry: Pick<LogEntry, "outcome" | "reason" | "status">, setting = ofBridge ? bridge.knownLogSetting(call.tool!) : { known: true }): boolean => {
      // SAP decides per tool. If it says nothing the setting of the edge counts, and if nobody knows it the arguments stay out.
      const level = setting.known ? setting.level ?? config.log : "short";
      if (level === "none" && entry.outcome === "ok" && setting.reads) return true;
      return log.write({
        event: "call", ...entry, person: person(session.identity), client: session.client.name, method: call.method,
        ...(call.tool === undefined ? {} : { tool: call.tool }), ...(call.target === undefined ? {} : { target: call.target }),
        ...(level === "full" && call.arguments !== undefined ? { arguments: shorten(call.arguments) } : {}),
        ...(call.trace === undefined ? {} : { trace: call.trace }), ms: Date.now() - started,
      });
    };

    const wait = limiter.take(session.identity.subject);
    if (wait) {
      if (news.is(`limit ${session.identity.subject}`)) write({ outcome: "refused", reason: "limit", status: 429 }, { known: false });
      response.setHeader("Retry-After", wait);
      return rpcError(response, 429, call.id, -32000, `Too many calls, try again in ${wait} seconds`);
    }

    const nameHeader = request.headers["mcp-name"];
    const named = call.tool ?? call.target;
    if (named !== undefined && nameHeader !== undefined && nameHeader !== named)
      return rpcError(response, 400, call.id, -32020, "Header mismatch: Mcp-Name does not match the body");
    const refusal = (tool: unknown): string | undefined => {
      if (!isToolName(tool)) return "no valid tool name";
      if (blocks.get(tool)) return "blocked";
      if (odata.owns(tool)) return rules.grants(people.names(session.identity), tool) ? undefined : "no rule allows it for the person";
      return rules.allows(people.names(session.identity), tool) ? undefined : "not in the rules of the person";
    };
    if (call.id !== undefined && !methods.includes(call.method)) {
      write({ outcome: "refused", reason: "unknown method", status: 404 });
      return rpcError(response, 404, call.id, -32601, "Method not found");
    }
    const refused = call.method === "tools/call" ? refusal(call.tool) : undefined;
    if (refused) {
      write({ outcome: "refused", reason: refused, status: 200 });
      return rpcError(response, 200, call.id, -32602, `The edge does not allow this tool: ${refused}`);
    }

    let idToken: string;
    try {
      idToken = await oauth.idToken(session);
    } catch (error) {
      if (error instanceof SignInExpired) {
        write({ outcome: "refused", reason: "sign-in expired", status: 401 });
        return signInNeeded(response, true);
      }
      console.error("Renewal failed:", (error as Error).message);
      write({ outcome: "error", reason: "identity provider not reachable", status: 502 });
      return rpcError(response, 502, call.id, -32000, "The identity provider is not reachable");
    }

    // SAP does not log what comes through a service, so there must be no change without a trace here
    const beforeChange = (): boolean => write({ outcome: "started" });

    const allowed = (tool: string): boolean => !refusal(tool);
    const ofPerson = {
      tool: (tool: string): boolean => !odata.owns(tool) && allowed(tool),
      system: (alias: string): boolean => rules.reaches(people.names(session.identity), alias),
    };
    const answer = async (): Promise<Answer> => {
      if (call.method === "tools/call") return odata.owns(call.tool!) ? odata.call(call.message, call.tool!, idToken, session.identity.subject, beforeChange) : bridge.call(request.headers, call.message, idToken);
      if (call.target !== undefined) return bridge.read(request.headers, call.message, idToken, ofPerson);
      const more = !odata.any ? undefined : call.method === "tools/list" ? await odata.list(idToken, allowed) : { tools: [], problems: [] };
      return bridge.all(request.headers, call.message, idToken, ofPerson, more);
    };
    const [{ status, body: content, outcome, reason, isRoutine }, setting] = await Promise.all([answer(), ofBridge ? bridge.logSetting(call.tool!, idToken) : undefined]);
    const isLogged = isRoutine || write({ outcome, status, ...(reason === undefined ? {} : { reason }) }, setting);
    // A change has its first entry already, and the client must hear that it was saved
    if (!isLogged && call.tool !== undefined && !ofBridge && !odata.writes(call.tool)) return rpcError(response, 503, call.id, -32000, "The log of the edge is not writable");
    response.statusCode = status;
    if (content !== undefined) response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(content);
  }

  function signInNeeded(response: ServerResponse, invalid: boolean): void {
    response.setHeader("WWW-Authenticate", `Bearer ${invalid ? 'error="invalid_token", ' : ""}resource_metadata="${oauth.resourceMetadataUrl}"`);
    json(response, 401, { error: invalid ? "invalid_token" : "unauthorized" });
  }

  const listener: RequestListener = (request, response) => {
    handle(request, response).catch((error: unknown) => {
      const tooLarge = error instanceof TooLarge;
      if (!tooLarge) console.error("Unexpected error:", (error as Error).message);
      if (response.headersSent) return void response.destroy();
      if (tooLarge) response.setHeader("Connection", "close");
      json(response, tooLarge ? 413 : 500, { error: tooLarge ? "too_large" : "server_error" });
    });
  };
  return config.tls ? createHttpsServer(config.tls, listener) : createHttpServer(listener);
}

/** Who sends requests without a sign-in */
function source(request: IncomingMessage, behindProxy: boolean): string {
  const own = request.socket.remoteAddress ?? "";
  const forwarded = behindProxy ? String(request.headers["x-forwarded-for"] ?? "").split(",").at(-1)! : "";
  return networkOf(forwarded) ?? networkOf(own) ?? own;
}

const maxLoggedArguments = 10_000;

function shorten(value: unknown): unknown {
  const text = JSON.stringify(value);
  return text.length > maxLoggedArguments ? `${text.slice(0, maxLoggedArguments)}… (${text.length} characters)` : value;
}

/** W3C Trace Context, neither ID may be zero */
const isTrace = /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;

/** Only what the edge needs. SAP checks the message itself. */
function readCall(body: Buffer): Call | undefined {
  const text = body.toString("utf8");
  const message = parseExact(text);
  if (!isObject(message) || typeof message.method !== "string" || hasDuplicateNames(text)) return undefined;
  const { id, method, params } = message;
  const call: Call = { message, method: method.slice(0, 100) };
  if (typeof id === "string") call.id = id;
  else if (id !== undefined) {
    const number = Number(JSON.stringify(id));
    if (!Number.isSafeInteger(number)) return undefined;
    call.id = number;
  }
  const kind = Object.hasOwn(reads, method) ? reads[method] : undefined;
  if (kind) call.target = isObject(params) && typeof params[kind] === "string" ? params[kind].slice(0, 500) : "";
  if (method === "tools/call" && isObject(params)) {
    call.tool = typeof params.name === "string" ? params.name.slice(0, 200) : "";
    call.arguments = params.arguments;
    // One ID for the log here and the audit in SAP. The one of the client, if it sends a valid one
    const meta = isObject(params._meta) ? params._meta : {};
    call.trace = typeof meta.traceparent === "string" && isTrace.test(meta.traceparent) ? meta.traceparent : `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`;
    call.message = { ...message, params: { ...params, _meta: { ...meta, traceparent: call.trace } } };
  }
  return call;
}

function readCookie(request: IncomingMessage, name: string): string {
  const entry = (request.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  const value = entry?.slice(name.length + 1) ?? "";
  return /^[\w-]{43}$/.test(value) ? value : "";
}

function html(response: ServerResponse, status: number, body: string): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(body);
}

function redirect(response: ServerResponse, location: string): void {
  response.statusCode = 303;
  response.setHeader("Location", location);
  response.end();
}

function rpcError(response: ServerResponse, status: number, id: string | number | undefined, code: number, message: string): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(errorBody(id, code, message));
}
