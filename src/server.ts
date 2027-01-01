import { existsSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { isLoopback, type Config } from "./config.ts";
import { Limiter } from "./limiter.ts";
import { EdgeLog, type LogEntry } from "./log.ts";
import { AuthorizationServer, OAuthError } from "./oauth.ts";
import { IdentityProvider, SignInExpired } from "./oidc.ts";
import { consentPage, errorPage } from "./pages.ts";
import { SapSystem } from "./sap.ts";
import { randomToken } from "./store.ts";

const maxMcpBody = 262_144; // the same as in SAP
const maxFormBody = 16_384;

type Call = { id?: string | number; method: string; tool?: string; arguments?: unknown };

export function createEdge(config: Config): Server {
  const oauth = new AuthorizationServer(config, new IdentityProvider(config));
  const sap = new SapSystem(config);
  const limiter = new Limiter(config.callsPerMinute);
  const log = new EdgeLog(config.dataDir, config.logDays);
  const stopFile = join(config.dataDir, "STOP");
  const secure = config.url.startsWith("https:");
  const cookieName = secure ? "__Host-edge-sign-in" : "edge-sign-in";

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const url = new URL(request.url ?? "/", config.url);
    const route = `${request.method} ${url.pathname}`;
    const stopped = existsSync(stopFile);

    if (route === "GET /health") return json(response, stopped ? 503 : 200, { status: stopped ? "stopped" : "ok" });
    if (stopped) {
      if (url.pathname === "/mcp") log.write({ event: "call", outcome: "refused", reason: "stopped" });
      return json(response, 503, { error: "stopped", error_description: "The edge is switched off by its operator" });
    }
    if (url.pathname === "/mcp") return mcp(request, response);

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
        response.setHeader("Set-Cookie", `${cookieName}=${own}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600${secure ? "; Secure" : ""}`);
        const local = isLoopback(new URL(`http://${redirectHost}`));
        return html(response, 200, consentPage(accept, { id, client: client.name, redirectHost, local }));
      }
      if (route === "POST /consent") {
        const form = new URLSearchParams((await readBody(request, maxFormBody)).toString("utf8"));
        const id = form.get("id") ?? "";
        return redirect(response, form.get("answer") === "yes" ? await oauth.confirm(id, browser) : oauth.cancel(id, browser));
      }
      const { location, session } = await oauth.finish(url.searchParams, browser);
      log.write(session
        ? { event: "sign-in", outcome: "ok", person: person(session.identity), client: session.client.name }
        : { event: "sign-in", outcome: "refused", reason: "cancelled or not on the list of people" });
      return redirect(response, location);
    } catch (error) {
      if (error instanceof TooLarge) throw error;
      if (!(error instanceof OAuthError)) {
        console.error("Sign-in failed:", (error as Error).message);
        log.write({ event: "sign-in", outcome: "error", reason: "identity provider" });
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
    if (!session) return signInNeeded(response, request.headers.authorization !== undefined);
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      return json(response, 405, { error: "method_not_allowed" });
    }

    const body = await readBody(request, maxMcpBody);
    const call = readCall(body);
    if (!call) return rpcError(response, 400, undefined, -32600, "Invalid request");

    const write = (entry: Pick<LogEntry, "outcome" | "reason" | "status">): void => log.write({
      event: "call", ...entry, person: person(session.identity), client: session.client.name, method: call.method,
      ...(call.tool === undefined ? {} : { tool: call.tool }),
      ...(config.log === "full" && call.arguments !== undefined ? { arguments: call.arguments } : {}),
      ms: Date.now() - started,
    });

    const wait = limiter.take(session.identity.subject);
    if (wait) {
      write({ outcome: "refused", reason: "limit", status: 429 });
      response.setHeader("Retry-After", wait);
      return rpcError(response, 429, call.id, -32000, `Too many calls, try again in ${wait} seconds`);
    }

    let answer: IncomingMessage;
    try {
      answer = await sap.send(request.headers, body, await oauth.idToken(session));
    } catch (error) {
      if (error instanceof SignInExpired) {
        write({ outcome: "refused", reason: "sign-in expired", status: 401 });
        return signInNeeded(response, true);
      }
      console.error("Call failed:", (error as Error).message);
      write({ outcome: "error", reason: "not reachable", status: 502 });
      return rpcError(response, 502, call.id, -32000, "The SAP system or the identity provider is not reachable");
    }

    const status = answer.statusCode ?? 502;
    const isJson = /^application\/json\b/i.test(answer.headers["content-type"] ?? "");
    if (status === 401 || status === 403) {
      answer.resume();
      const reason = status === 401 ? "SAP did not accept the person" : "no authorization in SAP";
      write({ outcome: "refused", reason, status });
      // Not 401: a new sign-in at the edge would not help, and clients would ask for it again and again
      return rpcError(response, 403, call.id, -32000, status === 401
        ? "SAP did not accept this sign-in. Is the account assigned to an SAP user?"
        : "The SAP user is not allowed to use this server");
    }
    if (!isJson && status !== 202) {
      answer.resume(); // SAP answers with an HTML page if the service is missing or has failed
      write({ outcome: "error", reason: "SAP sent no MCP answer", status });
      return rpcError(response, 502, call.id, -32000, `SAP sent no MCP answer (HTTP ${status})`);
    }
    response.statusCode = status;
    if (isJson) response.setHeader("Content-Type", "application/json; charset=utf-8");
    try {
      await pipeline(answer, response);
      write({ outcome: status < 400 ? "ok" : "error", status });
    } catch {
      write({ outcome: "error", reason: "connection lost", status });
    }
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

class TooLarge extends Error {}

async function readBody(request: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new TooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Only what the log needs. SAP checks the message itself. */
function readCall(body: Buffer): Call | undefined {
  let message: unknown;
  try {
    message = JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isObject(message) || typeof message.method !== "string") return undefined;
  const { id, method, params } = message;
  const call: Call = { method: method.slice(0, 100) };
  if (typeof id === "string" || typeof id === "number") call.id = id;
  if (method === "tools/call" && isObject(params)) {
    call.tool = String(params.name).slice(0, 200);
    call.arguments = params.arguments;
  }
  return call;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const person = (identity: { email: string; subject: string }): string => identity.email || identity.subject;

function readCookie(request: IncomingMessage, name: string): string {
  const entry = (request.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  const value = entry?.slice(name.length + 1) ?? "";
  return /^[\w-]{43}$/.test(value) ? value : "";
}

function json(response: ServerResponse, status: number, body: object): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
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
  json(response, status, { jsonrpc: "2.0", ...(id === undefined ? {} : { id }), error: { code, message } });
}
