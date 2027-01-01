import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "../src/config.ts";
import { hasDuplicateNames } from "../src/json.ts";
import { startAll } from "./fakes.ts";

const clientId = "https://claude.ai/oauth/claude-code-client-metadata";
const redirectUri = "http://localhost:3118/callback";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

async function setup(t: TestContext, change: Partial<Config> = {}) {
  const all = await startAll(change);
  t.after(all.close);
  t.mock.method(console, "error", () => {});
  const { url, config } = all;
  const get = (path: string, headers: Record<string, string> = {}) => fetch(url + path, { redirect: "manual", headers });
  const form = (path: string, values: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(url + path, { method: "POST", redirect: "manual", headers, body: new URLSearchParams(values) });
  const query = (change: Record<string, string> = {}) => `/authorize?${new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: "s1", code_challenge: challenge,
    code_challenge_method: "S256", resource: `${config.url}/mcp`, ...change })}`;
  const open = async () => {
    const page = await get(query());
    return { html: await page.clone().text(), cookie: page.headers.get("set-cookie")!.split(";")[0]!, id: /name="id" value="([^"]+)"/.exec(await page.text())![1]! };
  };
  const toProvider = async (id: string, cookie: string) => (await form("/consent", { id, answer: "yes" }, { cookie })).headers.get("location")!;
  /** Address at the edge to which the provider sends the browser */
  const fromProvider = async (location: string) => new URL((await fetch(location, { redirect: "manual" })).headers.get("location")!);
  const code = async () => {
    const { id, cookie } = await open();
    const back = await fromProvider(await toProvider(id, cookie));
    const done = await get(back.pathname + back.search, { cookie });
    return new URL(done.headers.get("location") ?? "http://failed");
  };
  const redeem = (value: string, change: Record<string, string> = {}) => form("/token", {
    grant_type: "authorization_code", code: value, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, ...change });
  const renew = (token: string) => form("/token", { grant_type: "refresh_token", refresh_token: token, client_id: clientId });
  const signIn = async () => (await (await redeem((await code()).searchParams.get("code")!)).json()) as { access_token: string; refresh_token: string; expires_in: number };
  const call = (token: string, message: object = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "orders", arguments: { customer: "17" } } }, headers: Record<string, string> = {}) =>
    fetch(`${url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(message) });
  const log = () => readdirSync(join(config.dataDir, "log")).flatMap((name) =>
    readFileSync(join(config.dataDir, "log", name), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
  return { ...all, get, form, query, open, toProvider, fromProvider, code, redeem, renew, signIn, call, log };
}

test("without a token the client learns where to sign in", async (t) => {
  const { get, config, call, sap } = await setup(t);
  const answer = await get("/mcp");
  assert.equal(answer.status, 401);
  const metadata = /resource_metadata="([^"]+)"/.exec(answer.headers.get("www-authenticate")!)![1]!;
  const resource = await (await get(new URL(metadata).pathname)).json() as Record<string, unknown>;
  assert.equal(resource.resource, `${config.url}/mcp`);
  assert.deepEqual(resource.authorization_servers, [config.url]);
  assert.equal((await call("x".repeat(43))).status, 401);
  assert.equal(sap.calls.length, 0);
});

test("a call runs with the ID token of the person, and nothing else of the client reaches SAP", async (t) => {
  const { signIn, call, sap, log } = await setup(t);
  const { access_token } = await signIn();
  const answer = await call(access_token, undefined, { cookie: "a=b", "x-other": "1", "mcp-name": "orders" });
  assert.equal(answer.status, 200);
  assert.match(await answer.text(), /secret data of 111/);
  assert.equal(answer.headers.get("set-cookie"), null);
  const [arrived] = sap.calls;
  assert.equal(arrived!.person, "111");
  assert.equal(arrived!.headers["mcp-name"], "orders");
  assert.equal(arrived!.headers.cookie, undefined);
  assert.equal(arrived!.headers["x-other"], undefined);
  assert.doesNotMatch(JSON.stringify(arrived), new RegExp(access_token));
  const entry = log().find((line) => line.event === "call");
  assert.deepEqual([entry.outcome, entry.person, entry.tool, entry.client, entry.arguments], ["ok", "anna@example.com", "orders", "Claude Code", undefined]);
});

test("two people keep their own identity", async (t) => {
  const { signIn, call, provider } = await setup(t);
  const anna = await signIn();
  provider.person = { sub: "222", email: "ben@example.com" };
  const ben = await signIn();
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const answers = await Promise.all([anna, ben, anna, ben].map(async ({ access_token }) => (await call(access_token, list)).text()));
  assert.deepEqual(answers.map((text) => /orders_of_(\d+)/.exec(text)![1]), ["111", "222", "111", "222"]);
});

test("unknown clients and redirect addresses get a page, never a redirect", async (t) => {
  const { get, query } = await setup(t);
  for (const change of [
    { client_id: "https://evil.example/client" }, { redirect_uri: "https://evil.example/callback" }, { redirect_uri: "http://localhost:1/other" },
    { redirect_uri: "http://localhost.evil.example/callback" }, { redirect_uri: "http://a@localhost/callback" }, { redirect_uri: "javascript:alert(1)" },
    { code_challenge_method: "plain" }, { resource: "https://other.example/mcp" },
  ] as Record<string, string>[]) {
    const answer = await get(query(change));
    assert.equal(answer.status, 400, JSON.stringify(change));
    assert.equal(answer.headers.get("location"), null);
  }
  for (const uri of ["http://localhost:50123/callback", "http://127.0.0.1:9/callback"])
    assert.equal((await get(query({ redirect_uri: uri }))).status, 200);
});

test("only the browser that started a sign-in can continue it", async (t) => {
  const { open, form, get, toProvider, fromProvider } = await setup(t);
  const { id, cookie } = await open();
  const other = (await open()).cookie;
  assert.equal((await form("/consent", { id, answer: "yes" })).status, 400);
  assert.equal((await form("/consent", { id, answer: "yes" }, { cookie: other })).status, 400);
  const back = await fromProvider(await toProvider(id, cookie));
  assert.equal((await get(back.pathname + back.search, { cookie: other })).status, 400);
  assert.equal((await get(back.pathname + back.search, { cookie })).status, 303);
  assert.equal((await get(back.pathname + back.search, { cookie })).status, 400, "only once");
});

test("the provider is not reached before the person has agreed", async (t) => {
  const { open, get, form } = await setup(t);
  const { id, cookie, html } = await open();
  assert.match(html, /Claude Code/);
  assert.match(html, /localhost:3118/);
  assert.equal((await get(`/callback?state=${id}&code=x`, { cookie })).status, 400);
  const cancelled = new URL((await form("/consent", { id, answer: "no" }, { cookie })).headers.get("location")!);
  assert.deepEqual([cancelled.searchParams.get("error"), cancelled.searchParams.get("state")], ["access_denied", "s1"]);
});

test("an ID token with another nonce is refused", async (t) => {
  const { code, provider } = await setup(t);
  provider.nonce = "stolen";
  assert.equal((await code()).host, "failed");
});

test("a code works once, and only with its verifier and redirect address", async (t) => {
  const { code, redeem, config } = await setup(t);
  const first = await code();
  assert.equal(first.searchParams.get("iss"), config.url);
  assert.equal(first.searchParams.get("state"), "s1");
  assert.equal((await redeem(first.searchParams.get("code")!)).status, 200);
  assert.equal((await redeem(first.searchParams.get("code")!)).status, 400);
  for (const change of [{ code_verifier: "w".repeat(43) }, { redirect_uri: "http://localhost:1/callback" }, { client_id: "other" }] as Record<string, string>[])
    assert.equal((await redeem((await code()).searchParams.get("code")!, change)).status, 400, JSON.stringify(change));
});

test("a refresh token that comes back late ends the whole session", async (t) => {
  const { signIn, renew, call } = await setup(t);
  const first = await signIn();
  const second = await (await renew(first.refresh_token)).json() as typeof first;
  assert.equal((await renew(first.refresh_token)).status, 200, "two windows at the same moment");
  assert.equal((await call(second.access_token)).status, 200);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 31_000);
  const late = await renew(first.refresh_token);
  assert.equal(((await late.json()) as { error: string }).error, "invalid_grant");
  assert.equal((await call(second.access_token)).status, 401);
  assert.equal((await renew(second.refresh_token)).status, 400);
});

test("the ID token is renewed once before it expires, and a withdrawn account is out", async (t) => {
  const { signIn, call, provider } = await setup(t);
  provider.lifetime = 100;
  const { access_token } = await signIn();
  provider.lifetime = 3600;
  const answers = await Promise.all([call(access_token), call(access_token)]);
  assert.deepEqual(answers.map(({ status }) => status), [200, 200]);
  assert.equal(provider.refreshes, 1);
  provider.lifetime = 100;
  const other = await signIn();
  provider.refreshError = "invalid_grant";
  assert.equal((await call(other.access_token)).status, 401);
  assert.equal((await call(access_token)).status, 200);
});

test("only people on the list come in, if there is one", async (t) => {
  const { code, provider } = await setup(t, { people: ["anna@example.com"] });
  assert.ok((await code()).searchParams.get("code"));
  provider.person = { sub: "222", email: "ben@example.com" };
  assert.equal((await code()).searchParams.get("error"), "access_denied");
});

test("the limit counts per person", async (t) => {
  const { signIn, call, sap, provider } = await setup(t, { callsPerMinute: 2 });
  const { access_token } = await signIn();
  const again = await signIn(); // a second sign-in does not double the limit
  await call(access_token);
  await call(again.access_token);
  const refused = await call(access_token);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  assert.equal(sap.calls.length, 2);
  provider.person = { sub: "222", email: "ben@example.com" };
  assert.equal((await call((await signIn()).access_token)).status, 200);
});

test("the file STOP switches everything off and on without a restart", async (t) => {
  const { signIn, call, get, query, sap, config } = await setup(t);
  const { access_token } = await signIn();
  writeFileSync(join(config.dataDir, "STOP"), "");
  assert.equal((await call(access_token)).status, 503);
  assert.equal((await get(query())).status, 503);
  assert.equal((await get("/health")).status, 503);
  assert.equal(sap.calls.length, 0);
  rmSync(join(config.dataDir, "STOP"));
  assert.equal((await call(access_token)).status, 200);
});

test("pages of SAP never reach the client, and a missing SAP user is no reason to sign in again", async (t) => {
  const { signIn, call, sap, log } = await setup(t);
  const { access_token } = await signIn();
  sap.state.status = 401;
  const unknown = await call(access_token);
  assert.equal(unknown.status, 403);
  assert.match(await unknown.text(), /assigned to an SAP user/);
  Object.assign(sap.state, { status: 500, html: true });
  const failed = await call(access_token);
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /internals/);
  sap.server.closeAllConnections();
  await new Promise((resolve) => sap.server.close(resolve));
  assert.equal((await call(access_token)).status, 502);
  assert.deepEqual(log().filter((line) => line.event === "call").map((line) => line.outcome), ["refused", "error", "error"]);
});

test("the log holds arguments only at level full, and never returned data", async (t) => {
  const { signIn, call, log, config } = await setup(t, { log: "full" });
  const { access_token, refresh_token } = await signIn();
  await (await call(access_token)).text();
  assert.deepEqual(log().at(-1).arguments, { customer: "17" });
  const text = JSON.stringify(log());
  for (const secret of ["secret data", access_token, refresh_token, config.clientSecret]) assert.ok(!text.includes(secret));
});

test("other sites, other methods and large or broken messages stop at the edge", async (t) => {
  const { signIn, call, url, sap } = await setup(t);
  const { access_token } = await signIn();
  assert.equal((await call(access_token, undefined, { origin: "https://evil.example" })).status, 403);
  assert.equal((await fetch(`${url}/mcp`, { headers: { authorization: `Bearer ${access_token}` } })).status, 405);
  assert.equal((await call(access_token, [])).status, 400);
  assert.equal((await call(access_token, { jsonrpc: "2.0", id: 1, method: "x", params: { text: "a".repeat(262_144) } })).status, 413);
  assert.equal(sap.calls.length, 0);
});

test("a message that SAP would read differently than the edge is refused", async (t) => {
  const { signIn, url, sap } = await setup(t);
  const { access_token } = await signIn();
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hidden","arguments":{},"n\\u0061me":"shown"}}';
  const answer = await fetch(`${url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" }, body });
  assert.equal(answer.status, 400);
  assert.equal(sap.calls.length, 0);
  for (const fine of ['{"a":{"b":1},"b":"a"}', '[{"a":1},{"a":1}]', '{"a":"\\"a\\":{","b":["a","a"]}']) assert.equal(hasDuplicateNames(fine), false, fine);
  for (const wrong of ['{"a":{"b":1},"a":2}', '[{"x":[{}],"x" : 1}]']) assert.equal(hasDuplicateNames(wrong), true, wrong);
});
