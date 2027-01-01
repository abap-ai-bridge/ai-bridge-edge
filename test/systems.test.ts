import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readConfig } from "../src/config.ts";
import { parseExact } from "../src/json.ts";
import { fakeSap } from "./fakes.ts";
import { setup } from "./setup.ts";

const tool = { name: "post_goods_receipt", description: "Posts a goods receipt", inputSchema: { type: "object", properties: { order: { type: "integer", maximum: 12345678901234567890n.toString() } } } };
const rpc = (method: string, params?: object) => ({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
type Result = { result: { tools: { name: string; description: string }[]; instructions: string } };

async function two(t: TestContext) {
  const [ewm, erp] = [await fakeSap(), await fakeSap()];
  t.after(() => [ewm, erp].forEach(({ server }) => { server.close(); server.closeAllConnections(); }));
  for (const sap of [ewm, erp]) sap.state.tools = [tool];
  const all = await setup(t, { systems: [
    { alias: "EWM", description: "Warehouse Hamburg", services: [], url: new URL(ewm.url) },
    { alias: "erp", description: "", services: [], url: new URL(erp.url) },
  ] });
  const { access_token } = await all.signIn();
  const call = (message: object, headers?: Record<string, string>) => all.call(access_token, message, headers);
  return { ...all, ewm, erp, call };
}

test("the same tool of two systems appears twice, with the alias and the description of its system", async (t) => {
  const { call } = await two(t);
  const { result } = (await (await call(rpc("tools/list"))).json()) as Result;
  assert.deepEqual(result.tools.map(({ name, description }) => [name, description]), [
    ["EWM_post_goods_receipt", "[EWM: Warehouse Hamburg] Posts a goods receipt"], ["erp_post_goods_receipt", "[erp] Posts a goods receipt"]]);
  const start = (await (await call(rpc("initialize", { protocolVersion: "2025-11-25" }))).json()) as Result;
  assert.match(start.result.instructions, /"EWM_" run in EWM: Warehouse Hamburg/);
});

test("a call reaches exactly one system, with the name that SAP knows", async (t) => {
  const { call, ewm, erp, log } = await two(t);
  const used = ({ calls }: typeof ewm) => calls.filter(({ body }) => body.includes("tools/call")).length;
  const message = rpc("tools/call", { name: "erp_post_goods_receipt", arguments: { order: 1 } });
  assert.equal((await call(message, { "mcp-name": "erp_post_goods_receipt" })).status, 200);
  assert.deepEqual([ewm, erp].map(used), [0, 1]);
  const posted = erp.calls.find(({ body }) => body.includes("tools/call"))!;
  assert.equal(JSON.parse(posted.body).params.name, "post_goods_receipt");
  assert.equal(posted.headers["mcp-name"], "post_goods_receipt");
  assert.equal(log().at(-1).tool, "erp_post_goods_receipt");
  for (const name of ["post_goods_receipt", "ERP_post_goods_receipt", "_post_goods_receipt", "xyz_post_goods_receipt"])
    assert.match(await (await call(rpc("tools/call", { name }))).text(), /Unknown tool/, name);
  assert.equal((await call(message, { "mcp-name": "EWM_post_goods_receipt" })).status, 400);
  assert.deepEqual([ewm, erp].map(used), [0, 1]);
});

test("a system that fails takes only its own tools away", async (t) => {
  const { call, ewm, erp, log } = await two(t);
  Object.assign(ewm.state, { status: 500, html: true });
  const { result } = (await (await call(rpc("tools/list"))).json()) as Result;
  assert.deepEqual(result.tools.map(({ name }) => name), ["erp_post_goods_receipt"]);
  assert.match(log().at(-1).reason, /^EWM: /);
  erp.state.status = 401;
  assert.equal((await call(rpc("tools/list"))).status, 502, "nothing left");
});

test("large numbers arrive in SAP with all digits", async (t) => {
  const { signIn, url, sap } = await setup(t);
  const { access_token } = await signIn();
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"orders","arguments":{"id":12345678901234567890,"amount":1.10}}}';
  await fetch(`${url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" }, body });
  assert.match(sap.calls[0]!.body, /"id":12345678901234567890,"amount":1\.10/);
  assert.equal(JSON.stringify(parseExact('{"a":[1e400,-0.0]}')), '{"a":[1e400,-0.0]}');
});

test("a file with systems is checked at the start", () => {
  const folder = mkdtempSync(join(tmpdir(), "edge-"));
  const read = (systems: unknown, more: object = {}) => {
    const file = join(folder, "systems.json");
    writeFileSync(file, JSON.stringify(systems));
    return readConfig({ EDGE_URL: "http://localhost:8080", OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s", EDGE_SYSTEMS_FILE: file, ...more });
  };
  const url = "https://sap.example.com/sap/demo";
  const good = [{ alias: "EWM", description: "Warehouse", url }, { alias: "S4H-100", url }];
  assert.deepEqual(read(good).systems.map(({ alias, description }) => [alias, description]), [["EWM", "Warehouse"], ["S4H-100", ""]]);
  for (const wrong of [[], {}, [{ alias: "a", url }, { url }], [{ alias: "a", url }, { alias: "A", url }], [{ alias: "a_b", url }], [{ alias: "a", url: "http://sap.example.com" }], [{ alias: 1, url }]])
    assert.throws(() => read(wrong), Error, JSON.stringify(wrong));
  assert.throws(() => read(good, { SAP_URL: url }));
});
