import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Blocks } from "../src/blocks.ts";
import { readConfig, type SystemConfig } from "../src/config.ts";
import { checkSystems } from "../src/known-systems.ts";
import { networkOf } from "../src/limiter.ts";
import { EdgeLog } from "../src/log.ts";
import { ODataServices } from "../src/odata.ts";
import { Rules } from "../src/rules.ts";
import { fakeOData } from "./fake-odata.ts";
import { startUi } from "./setup.ts";

const rpc = (method: string, params?: object) => ({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
const use = (name: string, args: object = {}) => rpc("tools/call", { name, arguments: args });
const list = ["orders", "release"].map((name) => ({ name, inputSchema: {} }));

test("a rule stays in force when the address of the account changes", async (t) => {
  const { signIn, signInUi, wish, call, provider, sap } = await startUi(t, { people: ["ben@example.com", "new@example.com"] });
  sap.state.tools = list;
  const { cookie } = await signInUi();
  await wish(cookie, "rule", { name: "R", people: ["ben@example.com"], tools: ["orders"] });
  Object.assign(provider, { person: { sub: "222", email: "ben@example.com" }, lifetime: 60 });
  const before = (await signIn()).access_token;
  Object.assign(provider, { person: { sub: "222", email: "new@example.com" }, lifetime: 3600 });
  assert.equal((await call(before, use("orders"))).status, 401, "the lists of people are checked again");
  const { access_token } = await signIn();
  assert.match(await (await call(access_token, use("release"))).text(), /does not allow this tool/);
  assert.match(await (await call(access_token, use("orders"))).text(), /secret data/);
});

test("an account ID never counts as an address, and unknown addresses are marked", async (t) => {
  const { signIn, signInUi, wish, get, call, provider, sap } = await startUi(t);
  sap.state.tools = list;
  const { cookie } = await signInUi();
  await wish(cookie, "rule", { name: "R", people: ["anna@example.com", "typo@example.com", "sub:9"], tools: ["orders"] });
  const rules = (await (await get("/ui/api/rules", { cookie })).json()) as { unknown: string[] }[];
  assert.deepEqual(rules[0]!.unknown, ["typo@example.com"]);
  Object.assign(provider, { person: { sub: "anna@example.com", email: undefined } });
  assert.match(await (await call((await signIn()).access_token, use("orders"))).text(), /does not allow this tool/);
});

test("blocks, rules and switches follow a new alias and never another system", () => {
  const folder = mkdtempSync(join(tmpdir(), "edge-"));
  const system = (alias: string, host: string, service = host): SystemConfig =>
    ({ alias, description: "", url: new URL(`https://${host}/mcp?sap-client=1`), services: [{ name: "stock", description: "", url: new URL(`https://${service}/stock`) }] });
  const start = (...systems: SystemConfig[]) => {
    const parts = { blocks: new Blocks(folder), rules: new Rules(folder), odata: new ODataServices(systems.map((entry) => ({ system: { alias: entry.alias } as never, services: entry.services })), folder) };
    checkSystems(folder, systems, parts);
    return parts;
  };
  const first = start(system("", "a.example"));
  first.blocks.set("release", "anna");
  first.rules.save({ name: "R", people: ["ben"], tools: ["orders"] });
  first.odata.set("/stock", "Plant", { read: true, write: false });
  const second = start(system("ERP", "a.example"), system("EWM", "b.example"));
  assert.deepEqual([second.blocks.names(), second.rules.list()[0]!.tools], [["ERP_release"], ["ERP_orders"]]);
  assert.ok(second.odata.isUsed && !start(system("ERP", "a.example"), system("EWM", "b.example")).blocks.get("release"));
  assert.throws(() => start(system("ERP", "c.example", "a.example"), system("EWM", "b.example")), /another address/);
  assert.throws(() => start(system("ERP", "a.example", "c.example"), system("EWM", "b.example")), /another address/);
  assert.throws(() => start(system("ERP", "a.example"), system("NEW", "c.example")), /EWM is gone/);
  start(system("ERP", "a.example")); // one less is fine, but it has to be the same when it comes back
  assert.throws(() => start(system("ERP", "a.example"), system("EWM", "c.example")), /another address/);
  assert.deepEqual(start(system("PRD", "a.example"), system("EWM", "b.example")).blocks.names(), ["PRD_release"]);
  start(system("EWM", "b.example")); // gone for a while and back under another name
  assert.deepEqual(start(system("EWM", "b.example"), system("S4", "a.example")).blocks.names(), ["S4_release"]);
  rmSync(join(folder, "known-systems.json"));
  assert.throws(() => start(system("NEW", "a.example")), /S4_release .* belongs to none of the systems/);
  assert.deepEqual(start(system("S4", "a.example")).blocks.names(), ["S4_release"]);
});

test("a copied renewal token ends the session, however often it was renewed", async (t) => {
  const { signIn, renew, call } = await startUi(t);
  const owner = await signIn();
  let thief = owner;
  for (let count = 0; count < 12; count++) thief = (await (await renew(thief.refresh_token)).json()) as typeof owner;
  const [id, random] = owner.refresh_token.split(".");
  await renew(`${id}.${random}.${"x".repeat(43)}`);
  await renew(`${id}.${random}`);
  assert.equal((await call(thief.access_token)).status, 200, "only a token of the edge ends a session");
  assert.equal((await renew(owner.refresh_token)).status, 400);
  assert.equal((await call(thief.access_token)).status, 401);
  assert.equal((await renew(thief.refresh_token)).status, 400);
});

test("one network counts as one address, however it is written", () => {
  const cases = { "2001:db8::1:0:0:1": "2001:db8:0:0", "2001:DB8:0:0:5::1": "2001:db8:0:0", "[2001:db8:1:2::1]:443": "2001:db8:1:2", "::1": "0:0:0:0", "fe80::1%eth0": "fe80:0:0:0",
    "::ffff:1.2.3.4": "1.2.3.4", "1.2.3.4:5678": "1.2.3.4", " 1.2.3.4": "1.2.3.4", "1:2:3:4:5:6:7:8": "1:2:3:4", "1:2:3:4:5:6:7::": "1:2:3:4" };
  for (const [address, network] of Object.entries(cases)) assert.equal(networkOf(address), network, address);
  assert.deepEqual([networkOf(""), networkOf("unknown")], [undefined, undefined]);
});

test("requests without a sign-in are limited and do not fill the log", async (t) => {
  const { get } = await startUi(t);
  let limited = 0;
  for (let count = 0; count < 200; count++) if ((await get("/callback?state=x")).status === 429) limited++;
  assert.ok(limited > 50);
  const other = await startUi(t);
  for (let count = 0; count < 20; count++) {
    const { id, cookie } = await other.open();
    await other.get(`/callback?state=${id}`, { cookie });
    await other.form("/consent", { id, answer: "yes" }, { cookie });
    await other.get(`/callback?state=${id}`, { cookie });
  }
  for (let count = 0; count < 20; count++) await other.call("x".repeat(43));
  assert.equal(other.log().filter(({ event }) => event === "sign-in").length, 1);
  assert.equal(other.log().filter(({ reason }) => reason === "no valid token").length, 1);
  assert.equal((await other.get("//[")).status, 400);
});

test("behind a proxy every address has its own limit", async (t) => {
  const { get } = await startUi(t, { behindProxy: true });
  const ask = (address: string) => get("/callback?state=x", { "x-forwarded-for": `1.1.1.1, ${address}` });
  for (let count = 0; count < 121; count++) await ask("2.2.2.2");
  assert.equal((await ask("2.2.2.2")).status, 429);
  assert.equal((await ask("3.3.3.3")).status, 400);
});

test("one session cannot push out the others, and a code that comes twice ends it", async (t) => {
  const { signIn, renew, call, code, redeem } = await startUi(t);
  const first = await signIn();
  let last = first;
  for (let count = 0; count < 12; count++) last = (await (await renew(last.refresh_token)).json()) as typeof first;
  assert.equal((await call(first.access_token)).status, 401);
  assert.equal((await call(last.access_token)).status, 200);
  const value = (await code()).searchParams.get("code")!;
  const { access_token } = (await (await redeem(value)).json()) as typeof first;
  assert.equal((await redeem(value)).status, 400);
  assert.equal((await call(access_token)).status, 401);
  assert.equal((await call(last.access_token)).status, 200, "other sessions go on");
});

test("an answer that comes too late is not reported as not reachable", async (t) => {
  const { signIn, call, sap, log } = await startUi(t, { sapTimeoutMs: 300 });
  sap.state.tools = list;
  const { access_token } = await signIn();
  await call(access_token, rpc("tools/list"));
  sap.state.delay = 600;
  const late = await call(access_token, use("release"));
  assert.match(await late.text(), /"text":"There was no usable answer[^}]*}\],"isError":true/);
  assert.deepEqual([late.status, log().at(-1).outcome, log().at(-1).reason], [200, "error", "no answer"]);
  sap.state.delay = 0;
  sap.server.closeAllConnections();
  await new Promise((resolve) => sap.server.close(resolve));
  assert.match(await (await call(access_token, use("release"))).text(), /not reachable/);
});

test("without the log nobody reads through OData or loosens a setting, but blocking works", async (t) => {
  const odata = await fakeOData();
  t.after(odata.close);
  const all = await startUi(t, { systems: [{ alias: "ERP", description: "", services: odata.services }] });
  const { cookie } = await all.signInUi();
  const turn = (read: boolean) => all.wish(cookie, "odata", { entities: [{ service: "ERP/orders", entity: "Order" }], read, write: read });
  await turn(true);
  await all.wish(cookie, "rule", { name: "R", people: ["anna@example.com"], tools: ["ERP_orders_Order_read", "ERP_orders_Order_create"] });
  const { access_token } = await all.signIn();
  odata.state.write = "empty";
  assert.match(await (await all.call(access_token, use("ERP_orders_Order_create", { data: { Id: 1 } }))).text(), /"structuredContent":{"done":true}/, "saved, even if the answer is broken");
  const folder = join(all.config.dataDir, "log");
  renameSync(folder, `${folder}-gone`);
  writeFileSync(folder, "");
  const read = await all.call(access_token, use("ERP_orders_Order_read"));
  assert.equal(read.status, 503);
  assert.doesNotMatch(await read.text(), /rows/);
  const block = (blocked: boolean) => all.wish(cookie, "block", { tools: ["ERP_x"], blocked });
  assert.deepEqual([(await block(true)).status, (await block(false)).status], [200, 503]);
  assert.equal((await all.wish(cookie, "rule", { name: "S", people: ["anna@example.com"], tools: [] })).status, 503);
  assert.deepEqual([(await turn(true)).status, (await turn(false)).status], [503, 200]);
});

test("the log is read from the end, whatever its size", () => {
  const folder = mkdtempSync(join(tmpdir(), "edge-"));
  const log = new EdgeLog(folder, 90);
  const file = join(folder, "log", `edge-${new Date().toISOString().slice(0, 10)}.jsonl`);
  const lines = Array.from({ length: 3_000 }, (_, number) => JSON.stringify({ number, text: "ü".repeat(number % 50 === 0 ? 30_000 : 10) }));
  appendFileSync(file, `${lines.join("\n")}\n`);
  const numbers = (max: number) => (log.read(1, max) as { number: number }[]).map(({ number }) => number);
  assert.deepEqual(numbers(5_000), Array.from({ length: 3_000 }, (_, index) => 2_999 - index));
  assert.deepEqual(numbers(3), [2_999, 2_998, 2_997]);
});

test("an edge for others names the people who may sign in", () => {
  const read = (more: Record<string, string>) => readConfig({ EDGE_URL: "https://edge.example.com", OIDC_CLIENT_ID: "a", OIDC_CLIENT_SECRET: "b", SAP_URL: "https://sap.example.com/x", ...more });
  assert.throws(() => read({}), /EDGE_PEOPLE is missing/);
  assert.deepEqual([read({ EDGE_PEOPLE: "*" }).people, read({ EDGE_PEOPLE: "Ben@example.com" }).people], [[], ["ben@example.com"]]);
});
