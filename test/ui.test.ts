import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Blocks } from "../src/blocks.ts";
import { createEdge } from "../src/server.ts";
import { setup, startUi } from "./setup.ts";

const tools = [
  { name: "orders", description: "Orders", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "release", description: "Release", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: false } },
];
const message = (method: string, params?: object) => ({ jsonrpc: "2.0", id: 7, method, ...(params ? { params } : {}) });

async function start(t: TestContext) {
  const all = await startUi(t);
  all.sap.state.tools = tools;
  const block = (cookie: string, body: object, headers?: Record<string, string>) => all.wish(cookie, "block", body, headers);
  return { ...all, block };
}

test("without EDGE_ADMINS there is no interface", async (t) => {
  const { get } = await setup(t);
  for (const path of ["/ui/", "/ui/api/log", "/ui/index.html"]) assert.equal((await get(path)).status, 404);
});

test("only people in EDGE_ADMINS see data, and a token of a client does not open the interface", async (t) => {
  const { get, signIn, signInUi, call, provider, config } = await start(t);
  const { access_token } = await signIn();
  assert.equal((await get("/ui/api/log")).status, 401);
  assert.equal((await get("/ui/api/log", { authorization: `Bearer ${access_token}`, cookie: `edge-ui=${access_token}` })).status, 401);
  const { location, cookie } = await signInUi();
  assert.equal(location, `${config.url}/ui/`);
  assert.deepEqual(await (await get("/ui/api/me", { cookie })).json(), { person: "anna@example.com" });
  assert.equal((await call(cookie.split("=")[1]!)).status, 401, "and the other way round");
  await get("/ui/sign-out", { cookie });
  assert.equal((await get("/ui/api/me", { cookie })).status, 401);
  provider.person = { sub: "222", email: "ben@example.com" };
  assert.deepEqual(await signInUi(), { location: `${config.url}/ui/refused`, cookie: "" });
});

test("a blocked tool disappears from the list and is refused, also after a restart", async (t) => {
  const { get, signIn, signInUi, block, call, sap, log, config } = await start(t);
  const { access_token } = await signIn();
  const { cookie } = await signInUi();
  const names = async () => ((await (await call(access_token, message("tools/list"))).json()) as { result: { tools: { name: string }[] } }).result.tools.map(({ name }) => name);
  assert.deepEqual(await names(), ["orders", "release"]);
  assert.equal((await block(cookie, { tools: ["release"], blocked: true })).status, 200);
  assert.deepEqual(await names(), ["orders"]);
  const before = sap.calls.length;
  const refused = await call(access_token, message("tools/call", { name: "release", arguments: {} }));
  assert.match(await refused.text(), /"id":7.*not allow this tool: blocked/);
  assert.equal(sap.calls.length, before);
  assert.equal(log().at(-1).reason, "blocked");
  assert.equal((await call(access_token, message("tools/call", { name: "orders" }))).status, 200);

  const list = (await (await get("/ui/api/tools", { cookie })).json()) as { tools: Record<string, unknown>[] };
  assert.deepEqual(list.tools.map(({ name, kind, blocked, blockedBy }) => [name, kind, blocked, blockedBy]),
    [["orders", "read", false, ""], ["release", "write", true, "anna@example.com"]]);
  assert.equal(new Blocks(config.dataDir).get("release")?.by, "anna@example.com");
  await block(cookie, { tools: ["release"], blocked: false });
  assert.deepEqual(await names(), ["orders", "release"]);
  assert.deepEqual(log().filter(({ event }) => /block/.test(event)).map(({ event, tool, person }) => [event, tool, person]),
    [["block", "release", "anna@example.com"], ["unblock", "release", "anna@example.com"]]);
});

test("names that SAP could read as another tool do not get past a block", async (t) => {
  const { signIn, call, sap } = await start(t);
  const { access_token } = await signIn();
  for (const name of ["release ", " release", "release\u0000", "", ["release"], 1, undefined])
    assert.match(await (await call(access_token, message("tools/call", { name }))).text(), /no valid tool name/);
  assert.equal(sap.calls.length, 0);
});

test("other sites and broken wishes cannot change a block", async (t) => {
  const { signInUi, block, config } = await start(t);
  const { cookie } = await signInUi();
  const wish = { tools: ["orders"], blocked: true };
  assert.equal((await block(cookie, wish, { origin: "https://evil.example" })).status, 403);
  assert.equal((await block(cookie, wish, { "content-type": "text/plain" })).status, 403);
  assert.equal((await block("", wish)).status, 401);
  for (const broken of [{}, { tools: ["a b"], blocked: true }, { tools: "orders", blocked: true }, { tools: ["orders"] }])
    assert.equal((await block(cookie, broken)).status, 400);
  assert.equal(new Blocks(config.dataDir).size, 0);
});

test("blocked tools stay visible when SAP does not answer, and a damaged file stops the start", async (t) => {
  const { get, signInUi, block, sap, config } = await start(t);
  const { cookie } = await signInUi();
  await block(cookie, { tools: ["release"], blocked: true });
  Object.assign(sap.state, { status: 500, html: true });
  const answer = (await (await get("/ui/api/tools", { cookie })).json()) as { tools: { name: string }[]; problem: string };
  assert.deepEqual([answer.tools.map(({ name }) => name), answer.problem], [["release"], `${config.systems[0]!.url!.host}: SAP sent no MCP answer`]);
  const file = join(config.dataDir, "blocked-tools.json");
  writeFileSync(file, readFileSync(file, "utf8").slice(0, 10));
  assert.throws(() => createEdge(config));
});

test("the log and the access point are shown without secrets, files outside the interface are not", async (t) => {
  const { get, signIn, signInUi, call, config, url } = await start(t);
  const { access_token } = await signIn();
  await (await call(access_token)).text();
  const { cookie } = await signInUi();
  const { entries } = (await (await get("/ui/api/log?days=7", { cookie })).json()) as { entries: { event: string; tool?: string }[] };
  assert.deepEqual(entries.map(({ event }) => event), ["sign-in", "call", "sign-in"]);
  const access = await (await get("/ui/api/access", { cookie })).text();
  assert.match(access, /"name":"demo"/);
  assert.doesNotMatch(access, new RegExp(config.clientSecret));
  for (const path of ["..%2f..%2fpackage.json", "%2e%2e/%2e%2e/package.json", "..%5c..%5cpackage.json", "%00.html", "%zz.html"])
    assert.equal((await fetch(`${url}/ui/${path}`, { headers: { cookie } })).status, 404, path);
});

test("the interface consists of its own files only", async (t) => {
  const { get } = await start(t);
  const names = ["index.html", "style.css", "app.js", "dom.js", "texts.js"];
  const content = await Promise.all(names.map(async (name) => {
    const response = await get(`/ui/${name}`);
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get("content-security-policy")!, /default-src 'none'; script-src 'self'; style-src 'self';.*trusted-types 'none'/);
    return response.text();
  }));
  assert.deepEqual(content.join("\n").match(/\w+:\/\/[^"'\s]+/g), ["http://www.w3.org/2000/svg"], "nothing is loaded from elsewhere");
  for (const path of ["tsconfig.json", "../package.json", "%2e%2e%2fpackage.json", "constructor", "%00"]) assert.equal((await get(`/ui/${path}`)).status, 404, path);
});

test("every text of the interface exists in both languages", () => {
  const read = (name: string) => readFileSync(new URL(`../ui/${name}`, import.meta.url), "utf8");
  const [english, german] = read("texts.js").split("export const german").map((part) => new Set([...part.matchAll(/^ {2}"([^"]+)":/gm)].map(([, key]) => key!)));
  assert.deepEqual([...english!].sort(), [...german!].sort());
  const used = [...(read("app.js") + read("dom.js")).matchAll(/(?:\btext\(|\b(?:head|title|hint|none|text): )"([\w.-]+)"/g)].map(([, key]) => key!);
  assert.ok(used.length > 50);
  assert.deepEqual(used.filter((key) => !english!.has(key)), []);
  const events = ["call", "sign-in", "block", "unblock", "rule-saved", "rule-deleted", "odata-switched"].map((event) => `event.${event}`);
  assert.deepEqual(events.filter((key) => !english!.has(key)), []);
});
