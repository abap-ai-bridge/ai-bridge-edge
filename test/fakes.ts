import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { readConfig, type Config } from "../src/config.ts";
import { createEdge } from "../src/server.ts";

const listen = (server: Server, port = 0): Promise<number> =>
  new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

/** Identity provider that signs in `person` without asking */
export async function fakeProvider() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const codes = new Map<string, URLSearchParams>();
  const state = { person: { sub: "111", email: "anna@example.com" }, lifetime: 3600, refreshes: 0, refreshError: "", nonce: "", issuer: "" };
  const idToken = (nonce?: string) => new SignJWT({ ...state.person, email_verified: true, ...(nonce ? { nonce } : {}) })
    .setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(state.issuer).setAudience("edge-client")
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + state.lifetime).sign(privateKey);
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, state.issuer);
    const json = (status: number, body: object) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname === "/.well-known/openid-configuration")
      return json(200, { issuer: state.issuer, authorization_endpoint: `${state.issuer}/auth`, token_endpoint: `${state.issuer}/token`, jwks_uri: `${state.issuer}/keys` });
    if (url.pathname === "/keys") return json(200, { keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] });
    if (url.pathname === "/auth") {
      const code = randomBytes(8).toString("hex");
      codes.set(code, url.searchParams);
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state")!);
      return response.writeHead(302, { location: back.href }).end();
    }
    let text = "";
    for await (const chunk of request) text += chunk;
    const form = new URLSearchParams(text);
    if (form.get("client_secret") !== "edge-secret") return json(401, { error: "invalid_client" });
    if (form.get("grant_type") === "refresh_token") {
      state.refreshes++;
      return state.refreshError ? json(400, { error: state.refreshError }) : json(200, { id_token: await idToken() });
    }
    const asked = codes.get(form.get("code")!);
    codes.delete(form.get("code")!);
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    if (!asked || asked.get("code_challenge") !== challenge) return json(400, { error: "invalid_grant" });
    return json(200, { id_token: await idToken(state.nonce || asked.get("nonce")!), refresh_token: "provider-refresh" });
  });
  state.issuer = `http://127.0.0.1:${await listen(server)}`;
  return { state, server };
}

/** The bridge in SAP: remembers what arrived and answers like ZCL_AIB_MCP_PROTOCOL */
export async function fakeSap() {
  const calls: { headers: IncomingHttpHeaders; body: string; person: string }[] = [];
  const state: { status: number; html: boolean; delay?: number; tools?: object[]; call?: object; /** answers to other methods, undefined: SAP does not know it */ more?: Record<string, object | undefined> } = { status: 200, html: false };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const token = (request.headers.authorization ?? "").slice(7);
    const person = JSON.parse(Buffer.from(token.split(".")[1] ?? "e30", "base64url").toString()).sub as string;
    calls.push({ headers: request.headers, body, person });
    if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
    response.setHeader("Set-Cookie", "SAP_SESSIONID=secret");
    if (state.html || state.status === 401) return response.writeHead(state.status, { "content-type": "text/html" }).end("<html>SAP internals</html>");
    const message = JSON.parse(body);
    if (message.id === undefined) return response.writeHead(202).end();
    const extra = message.params?._meta ? { resultType: "complete" } : {};
    const results: Record<string, object> = {
      initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "sap", version: "1" } },
      "server/discover": { supportedVersions: ["2026-07-28", "2025-11-25"], capabilities: { tools: {} }, ttlMs: 1000, cacheScope: "private" },
      "tools/list": { tools: state.tools ?? [{ name: `orders_of_${person}`, inputSchema: { type: "object" } }], ttlMs: 1000, cacheScope: "private" },
      "tools/call": state.call ?? { content: [{ type: "text", text: `secret data of ${person}` }], isError: false },
    };
    const result = { ...results, ...state.more }[message.method as string];
    if (!result) return response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }));
    response.writeHead(state.status, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ...extra, ...result } }));
  });
  return { calls, state, server, url: `http://127.0.0.1:${await listen(server)}/sap/zaib_mcp/demo` };
}

export async function startAll(change: Partial<Config> = {}) {
  const provider = await fakeProvider();
  const sap = await fakeSap();
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const config = {
    ...readConfig({ EDGE_URL: `http://localhost:${port}`, OIDC_ISSUER: provider.state.issuer, OIDC_CLIENT_ID: "edge-client", OIDC_CLIENT_SECRET: "edge-secret", SAP_URL: sap.url }),
    dataDir: mkdtempSync(join(tmpdir(), "edge-")), ...change,
  };
  const edge = createEdge(config);
  await listen(edge, port);
  const url = `http://127.0.0.1:${port}`;
  const close = () => {
    for (const server of [edge, sap.server, provider.server]) server.close(), server.closeAllConnections();
  };
  return { url, config, provider: provider.state, sap, close };
}
