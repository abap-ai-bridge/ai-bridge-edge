import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";
import { fakeOData } from "./fake-odata.ts";
import { startUi } from "./setup.ts";

const rpc = (method: string, params?: object) => ({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });

test("without a verified e-mail address rules do not silently fail to apply", async (t) => {
  const { signIn, signInUi, wish, call, provider, sap } = await startUi(t);
  sap.state.tools = [{ name: "orders", inputSchema: {} }];
  const { cookie } = await signInUi();
  Object.assign(provider, { person: { sub: "222", email: undefined } });
  const { access_token } = await signIn();
  const use = async () => (await call(access_token, rpc("tools/call", { name: "orders" }))).text();
  assert.match(await use(), /secret data/, "no rules at all: SAP decides alone");
  await wish(cookie, "rule", { name: "R", people: ["ben@example.com"], tools: [] });
  assert.match(await use(), /does not allow this tool/, "nobody knows whether this is Ben");
  await wish(cookie, "rule", { name: "S", people: ["sub:222"], tools: ["orders"] });
  assert.match(await use(), /secret data/, "a rule can name the ID of the account");
});

test("with Entra ID the object ID names a person everywhere, an address never does", async (t) => {
  const change = { idClaim: "oid" as const, admins: ["sub:aa-1"], people: ["sub:aa-1", "ben@example.com"] };
  const { signIn, signInUi, code, wish, call, provider, sap, log } = await startUi(t, change);
  sap.state.tools = [{ name: "orders", inputSchema: {} }];
  const as = (person: object) => Object.assign(provider, { person });
  as({ sub: "app-1", oid: "AA-1", email: undefined });
  const { cookie } = await signInUi();
  assert.equal((await wish(cookie, "rule", { name: "R", people: ["sub:aa-1"], tools: [] })).status, 200);
  const { access_token } = await signIn();
  assert.match(await (await call(access_token, rpc("tools/call", { name: "orders" }))).text(), /does not allow this tool/);
  for (const person of [{ sub: "aa-1", oid: "BB-2" }, { sub: "aa-1" }]) {
    as({ ...person, email: undefined });
    assert.equal((await code()).searchParams.get("code"), null);
  }
  assert.ok(log().some(({ outcome, person }) => outcome === "refused" && person === "sub:BB-2"), "the log shows the ID to enter");
});

test("the lists of people take addresses and account IDs, nothing else", () => {
  const read = (more: Record<string, string>) => readConfig({ EDGE_URL: "http://localhost:8080", OIDC_CLIENT_ID: "a", OIDC_CLIENT_SECRET: "b", SAP_URL: "https://sap.example.com/x", ...more });
  assert.deepEqual(read({ EDGE_ADMINS: "Anna@example.com, sub:AA-1" }).admins, ["anna@example.com", "sub:aa-1"]);
  for (const EDGE_ADMINS of ["aa-1", "sub:", "sub:<object ID>", "anna@"]) assert.throws(() => read({ EDGE_ADMINS }), /EDGE_ADMINS/, EDGE_ADMINS);
  assert.throws(() => read({ OIDC_ID_CLAIM: "email" }), /must be sub or oid/);
});

test("a renewed ID token without an e-mail address does not lift the rules", async (t) => {
  const { signIn, signInUi, wish, call, provider, sap } = await startUi(t);
  sap.state.tools = [{ name: "orders", inputSchema: {} }];
  const { cookie } = await signInUi();
  await wish(cookie, "rule", { name: "R", people: ["ben@example.com"], tools: ["orders"] });
  Object.assign(provider, { person: { sub: "222", email: "ben@example.com" }, lifetime: 60 });
  const { access_token } = await signIn();
  Object.assign(provider, { person: { sub: "222", email: undefined }, lifetime: 3600 });
  assert.match(await (await call(access_token, rpc("tools/call", { name: "orders" }))).text(), /secret data/);
  assert.equal(provider.refreshes, 1);
  assert.match(await (await call(access_token, rpc("tools/call", { name: "other" }))).text(), /does not allow this tool/);
});

test("nobody can fill the disk through the log", async (t) => {
  const { signIn, call, log, config, get } = await startUi(t, { callsPerMinute: 1, log: "full" });
  const { access_token } = await signIn();
  for (let count = 0; count < 20; count++) await call(access_token, rpc("tools/call", { name: "orders", arguments: { text: "x".repeat(1000) } }));
  const limited = log().filter(({ reason }) => reason === "limit");
  assert.equal(limited.length, 1);
  assert.equal(limited[0].arguments, undefined);
  writeFileSync(join(config.dataDir, "STOP"), "");
  for (let count = 0; count < 20; count++) assert.equal((await get("/mcp")).status, 503);
  assert.equal(log().filter(({ reason }) => reason === "stopped").length, 1);
});

test("a key of an unknown type cannot change the address", async (t) => {
  const odata = await fakeOData();
  t.after(odata.close);
  const all = await startUi(t, { systems: [{ alias: "ERP", description: "", services: odata.services }] });
  const { cookie } = await all.signInUi();
  await all.wish(cookie, "odata", { entities: [{ service: "ERP/orders", entity: "Odd" }], read: true, write: true });
  const tools = ["read", "update", "delete"].map((what) => `ERP_orders_Odd_${what}`);
  await all.wish(cookie, "rule", { name: "R", people: ["anna@example.com"], tools });
  const { access_token } = await all.signIn();
  const answer = await (await all.call(access_token, rpc("tools/call", { name: "ERP_orders_Odd_read", arguments: { key: { Id: "1),Order(7" } } }))).text();
  assert.ok(odata.calls.every(({ url }) => !url.includes("Order(7")), odata.calls.at(-1)!.url);
  assert.match(answer, /cannot be used as a key/);
});

test("only known MCP methods are passed on", async (t) => {
  const odata = await fakeOData();
  t.after(odata.close);
  const { signIn, call } = await startUi(t, { systems: [{ alias: "ERP", description: "", services: odata.services }] });
  const { access_token } = await signIn();
  for (const method of ["constructor", "__proto__", "resources/subscribe"]) assert.equal((await call(access_token, rpc(method))).status, 404, method);
  const bridge = await startUi(t);
  assert.equal((await bridge.call((await bridge.signIn()).access_token, rpc("resources/subscribe"))).status, 404);
  assert.equal(bridge.sap.calls.length, 0);
});

test("large and deeply nested messages do not stop the edge", async (t) => {
  const { signIn, get, url } = await startUi(t);
  const { access_token } = await signIn();
  const send = (body: string) => fetch(`${url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" }, body });
  const begun = Date.now();
  for (const value of [`"${"a".repeat(250_000)}"`, `"${"\\\\".repeat(120_000)}"`, "[".repeat(120_000) + "]".repeat(120_000), `"" ${" ".repeat(240_000)}`])
    await (await send(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"orders","arguments":{"v":${value}}}}`)).text();
  assert.ok(Date.now() - begun < 5_000);
  assert.equal((await get("/health")).status, 200);
});

test("no change through OData without an entry in the log", async (t) => {
  const odata = await fakeOData();
  t.after(odata.close);
  const all = await startUi(t, { systems: [{ alias: "ERP", description: "", services: odata.services }] });
  const { cookie } = await all.signInUi();
  await all.wish(cookie, "odata", { entities: [{ service: "ERP/orders", entity: "Order" }], read: true, write: true });
  await all.wish(cookie, "rule", { name: "R", people: ["anna@example.com"], tools: ["ERP_orders_Order_create", "ERP_orders_Order_read"] });
  const { access_token } = await all.signIn();
  const create = () => all.call(access_token, rpc("tools/call", { name: "ERP_orders_Order_create", arguments: { data: { Id: 8 } } }));
  await create();
  assert.deepEqual(all.log().filter(({ tool }) => tool).map(({ outcome }) => outcome), ["started", "ok"]);
  const posts = () => odata.calls.filter(({ method }) => method === "POST").length;
  assert.equal(posts(), 1);
  const folder = join(all.config.dataDir, "log");
  renameSync(folder, `${folder}-gone`);
  writeFileSync(folder, "");
  const refused = await create();
  assert.deepEqual([refused.status, posts()], [503, 1]);
  assert.match(await refused.text(), /Nothing was changed/);
  assert.equal((await all.call(access_token, rpc("tools/call", { name: "ERP_orders_Order_read" }))).status, 503);
});
