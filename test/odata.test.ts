import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readConfig } from "../src/config.ts";
import { readMetadata } from "../src/edmx.ts";
import { ODataServices } from "../src/odata.ts";
import { fakeSap } from "./fakes.ts";
import { fakeOData } from "./fake-odata.ts";
import { startUi } from "./setup.ts";

const rpc = (method: string, params?: object) => ({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
type Tool = { name: string; description: string; inputSchema: { properties: Record<string, { properties?: object }> }; annotations: object };

async function start(t: TestContext, withBridge = false) {
  const odata = await fakeOData();
  t.after(odata.close);
  const sap = await fakeSap();
  t.after(() => { sap.server.close(); sap.server.closeAllConnections(); });
  const all = await startUi(t, { systems: [{ alias: "ERP", description: "Finance", services: odata.services, ...(withBridge ? { url: new URL(sap.url) } : {}) }] });
  const { cookie } = await all.signInUi();
  const { access_token } = await all.signIn();
  const ask = async (message: object) => (await (await all.call(access_token, message)).json()) as { result: Record<string, any>; error?: { message: string } };
  const list = async () => (await ask(rpc("tools/list"))).result.tools as Tool[];
  const use = async (name: string, args: object = {}) => {
    const { result, error } = await ask(rpc("tools/call", { name, arguments: args }));
    return error ? { refused: error.message } : result.isError ? { error: result.content[0].text as string } : (result.structuredContent as Record<string, any>);
  };
  const turn = (entity: string, read: boolean, write: boolean, service = entity === "Stock" ? "ERP/stock" : "ERP/orders") => all.wish(cookie, "odata", { entities: [{ service, entity }], read, write });
  const allow = (...tools: string[]) => all.wish(cookie, "rule", { name: "OData", people: ["anna@example.com"], tools });
  return { ...all, odata, bridgeSap: sap, cookie, access_token, ask, list, use, turn, allow };
}

test("an entity needs the switch and a rule that names the tool, a star is not enough", async (t) => {
  const { list, use, turn, allow, odata, log, bridgeSap } = await start(t, true);
  bridgeSap.state.tools = [{ name: "orders_Order_read", inputSchema: {} }, { name: "free", inputSchema: {} }];
  assert.deepEqual((await list()).map(({ name }) => name), ["ERP_free"], "a tool of the bridge with the name of an OData tool is hidden");
  await turn("Order", true, false);
  assert.deepEqual((await list()).map(({ name }) => name), ["ERP_free"]);
  await allow("ERP_*");
  assert.deepEqual((await list()).map(({ name }) => name), ["ERP_free"]);
  assert.match((await use("ERP_orders_Order_read")).refused!, /no rule allows it/);
  await allow("ERP_orders_Order_read", "ERP_orders_Order_create", "ERP_stock_Stock_read");
  assert.deepEqual((await list()).map(({ name }) => name), ["ERP_free", "ERP_orders_Order_read"]);
  assert.match((await use("ERP_orders_Order_create", { data: { Id: 1 } })).refused!, /Unknown tool/, "writing is not switched on");
  assert.match((await use("ERP_stock_Stock_read")).refused!, /Unknown tool/);
  assert.ok(odata.calls.every(({ method, url }) => method === "GET" && url.includes("/$metadata")));
  assert.equal(bridgeSap.calls.filter(({ body }) => body.includes("tools/call")).length, 0);
  const entry = log().find(({ event }) => event === "odata-switched");
  assert.deepEqual([entry.person, entry.entities, entry.read, entry.write], ["anna@example.com", ["ERP/orders/Order"], true, false]);
});

test("without the ABAP AI Bridge the edge answers the client itself, and a silent service is no failure", async (t) => {
  const { ask, list, turn, allow, log } = await start(t);
  const begin = await ask(rpc("initialize", { protocolVersion: "2025-11-25" }));
  assert.equal(begin.result.protocolVersion, "2025-11-25");
  assert.match(begin.result.instructions, /"ERP_" run in ERP: Finance/);
  const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };
  assert.equal((await ask(rpc("server/discover", meta))).result.resultType, "complete");
  await turn("Order", true, true);
  await turn("Draft", true, true);
  await turn("Stock", true, true);
  await allow(...["Order", "Draft"].flatMap((name) => ["read", "create", "update", "delete"].map((what) => `ERP_orders_${name}_${what}`)), "ERP_stock_Stock_read", "ERP_stock_Stock_delete");
  const tools = await list();
  assert.deepEqual(tools.map(({ name }) => name.slice(4)).sort(), ["orders_Draft_read", "orders_Order_create", "orders_Order_delete", "orders_Order_read", "orders_Order_update", "stock_Stock_read"],
    "no writing for drafts, no deleting if the service does not offer it");
  const stock = tools.find(({ name }) => name === "ERP_stock_Stock_read")!;
  assert.match(stock.description, /^\[ERP: Finance\] Reads Stock \(Stock per day\)\. Fields: Material \(Material & Variant\), Day, Quantity$/);
  assert.deepEqual(stock.annotations, { readOnlyHint: true });
  assert.deepEqual(tools.find(({ name }) => name.endsWith("Order_delete"))!.annotations, { readOnlyHint: false, destructiveHint: true });
  const again = await start(t);
  again.odata.state.metadata = 403;
  await again.turn("Order", true, false);
  await again.allow("ERP_orders_Order_read");
  assert.deepEqual(await again.list(), []);
  assert.match(again.log().at(-1).reason, /^ERP\/orders: SAP does not allow/);
  assert.equal(log().at(-1).outcome, "ok");
});

test("reading sends a checked query as the person and returns only the known fields", async (t) => {
  const { use, turn, allow, odata } = await start(t);
  await turn("Stock", true, false);
  await turn("Order", true, false);
  await allow("ERP_stock_Stock_read", "ERP_orders_Order_read");
  const read = (args: object) => use("ERP_stock_Stock_read", args);
  assert.deepEqual(await read({ filter: "Material eq 'M''1/2' and Quantity gt 1", select: ["Quantity"], orderby: "Quantity desc, Day", top: 1, skip: 5 }),
    { rows: [{ Material: "M'1", Day: "2027-01-31T00:00:00", Quantity: "3.000", "@etag": 'W/"5"' }], more: true });
  const { url, headers } = odata.calls.at(-1)!;
  assert.ok(headers.authorization?.startsWith("Bearer ey"));
  const query = new URL(url, "http://x").searchParams;
  assert.equal(new URL(url, "http://x").pathname, "/v2/stock/Stock");
  assert.deepEqual(Object.fromEntries(query), { "sap-client": "001", $select: "Material,Day,Quantity", $top: "1", $skip: "5", $filter: "Material eq 'M''1/2' and Quantity gt 1", $orderby: "Quantity desc,Day" });
  await read({ key: { Material: "M'1/..", Day: "2027-01-31T00:00:00" } });
  assert.ok(odata.calls.at(-1)!.url.startsWith("/v2/stock/Stock(Material='M''1%2F..',Day=datetime'2027-01-31T00%3A00%3A00')?sap-client=001"), odata.calls.at(-1)!.url);
  assert.equal((await use("ERP_orders_Order_read")).rows[0].Amount, "12345678901234567.10", "no digit gets lost");
  assert.equal((await use("ERP_orders_Order_read", { key: { Id: 7 } })).row["@etag"], 'W/"1"');
  assert.equal(odata.calls.at(-1)!.url, "/v4/orders/Order(7)");

  const before = odata.calls.length;
  for (const args of [{ filter: "to_Secret/Salary gt 1" }, { select: ["to_Secret"] }, { orderby: "to_Secret/Salary" }, { top: 201 }, { top: 1.5 }, { skip: -1 }, { key: { Material: "M" } },
    { key: { Material: "M", Day: "1' or 1" } }, { key: { Material: "x".repeat(19), Day: "2027-01-31T00:00:00" } }, { $expand: "to_Secret" }]) assert.ok((await read(args)).error, JSON.stringify(args));
  assert.match((await use("ERP_orders_Order_read", { key: { Id: "7) or (1" } })).error!, /whole number/);
  assert.equal(odata.calls.length, before, "nothing of this reached SAP");
  assert.equal((await read({ filter: "BAD" })).error, "SAP: Invalid filter");
});

test("writing uses a CSRF token and protects the changes of others", async (t) => {
  const { use, turn, allow, odata, call, access_token } = await start(t);
  await turn("Order", false, true);
  await turn("Stock", false, true);
  await allow("ERP_orders_Order_create", "ERP_orders_Order_update", "ERP_orders_Order_delete", "ERP_orders_Order_read", "ERP_stock_Stock_create");
  assert.match((await use("ERP_orders_Order_read")).refused!, /Unknown tool/, "writing does not include reading");
  assert.deepEqual(await use("ERP_orders_Order_create", { data: { Id: 8, Note: "n", Amount: "1.10" } }), { done: true, row: { Id: 8, Note: "n" } });
  assert.deepEqual([odata.calls.at(-1)!.method, JSON.parse(odata.calls.at(-1)!.body)], ["POST", { Id: 8, Note: "n", Amount: "1.10" }]);
  assert.deepEqual(await use("ERP_stock_Stock_create", { data: { Material: "M2", Day: "2027-01-31T00:00:00" } }), { done: true, row: { Material: "M2" } });
  assert.equal(JSON.parse(odata.calls.at(-1)!.body).Day, "/Date(1801353600000)/");

  const update = (more: object) => use("ERP_orders_Order_update", { key: { Id: 7 }, data: { Note: "new" }, ...more });
  assert.match((await update({})).error!, /Nothing was changed\. Read the row first/);
  assert.match((await update({ etag: 'W/"0"' })).error!, /Somebody else/);
  assert.deepEqual(await update({ etag: 'W/"1"' }), { done: true });
  assert.deepEqual([odata.calls.at(-1)!.method, odata.calls.at(-1)!.url], ["PATCH", "/v4/orders/Order(7)"]);
  assert.deepEqual(await use("ERP_orders_Order_delete", { key: { Id: 7 }, etag: 'W/"1"' }), { done: true });

  const before = odata.calls.length;
  for (const args of [{ data: { Id: 9 } }, { data: { Unknown: 1 } }, { data: {} }, { data: { Note: "far too long" } }, { etag: "*" }, { etag: 'W/"1"\r\nX: 1' }]) assert.ok((await update(args)).error, JSON.stringify(args));
  assert.match((await use("ERP_stock_Stock_create", { data: { Material: "M2", Day: "2027-99-31T00:00:00" } })).error!, /valid date/);
  await call(access_token, { jsonrpc: "2.0", method: "tools/call", params: { name: "ERP_orders_Order_delete", arguments: { key: { Id: 7 }, etag: 'W/"1"' } } });
  assert.equal(odata.calls.length, before, "nothing of this reached SAP");

  odata.state.write = "html";
  assert.equal((await update({ etag: 'W/"1"' })).error, "SAP answered with HTTP 500");
  odata.state.write = "cut";
  assert.match((await update({ etag: 'W/"1"' })).error!, /Check whether the change was saved/);
});

test("the web interface shows all entities, and only its own page can switch them", async (t) => {
  const { get, cookie, wish, turn, odata, config } = await start(t);
  const show = async () => (await (await get("/ui/api/odata?fresh", { cookie })).json()) as { entities: Record<string, unknown>[]; problems: string[] };
  await turn("Stock", true, true);
  assert.deepEqual((await show()).entities.map(({ service, entity, version, writable, read, write }) => [service, entity, version, writable, read, write]), [
    ["ERP/stock", "Stock", "V2", true, true, true], ["ERP/orders", "Odd", "V4", true, false, false], ["ERP/orders", "Order", "V4", true, false, false], ["ERP/orders", "Draft", "V4", false, false, false]]);
  const body = { entities: [{ service: "ERP/orders", entity: "Order" }], read: true, write: true };
  assert.equal((await wish(cookie, "odata", body, { origin: "https://evil.example" })).status, 403);
  assert.equal((await wish("", "odata", body)).status, 401);
  assert.equal((await turn("Order", true, true, "ERP/unknown")).status, 400);
  odata.state.metadata = 500;
  const { entities, problems } = await show();
  assert.deepEqual([entities.map(({ entity }) => entity), problems.length], [["Stock"], 2], "what is switched on stays visible");
  assert.equal((await turn("Stock", false, false)).status, 200);
  assert.deepEqual((await show()).entities, []);
  writeFileSync(join(config.dataDir, "odata.json"), '{"ERP/stock/Stock":true}');
  assert.throws(() => new ODataServices([], config.dataDir), /damaged/);
});

test("damaged metadata and wrong settings are refused", () => {
  assert.throws(() => readMetadata('<!DOCTYPE x [<!ENTITY a "b">]><x/>'));
  assert.throws(() => readMetadata("<x>"));
  const file = join(mkdtempSync(join(tmpdir(), "edge-")), "systems.json");
  const read = (odata: unknown) => {
    writeFileSync(file, JSON.stringify([{ alias: "ERP", odata }]));
    return readConfig({ EDGE_URL: "http://localhost:8080", OIDC_CLIENT_ID: "a", OIDC_CLIENT_SECRET: "b", EDGE_SYSTEMS_FILE: file }).systems[0]!;
  };
  assert.equal(read([{ name: "stock", url: "https://erp.example.com/stock" }]).services[0]!.name, "stock");
  for (const wrong of [undefined, [], [{ name: "a_b", url: "https://x.example" }], [{ name: "a", url: "http://x.example" }], [{ name: "a", url: "https://x.example", confirm: "yes" }], [{ name: "a", url: "https://x.example" }, { name: "A", url: "https://x.example" }]])
    assert.throws(() => read(wrong), JSON.stringify(wrong));
});
