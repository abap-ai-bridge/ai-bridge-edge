import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { fakeSap } from "./fakes.ts";
import { fakeOData } from "./fake-odata.ts";
import { startUi } from "./setup.ts";

const tool = "ERP_orders_Order_delete";
const meta = (elicitation?: object) => ({ "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": elicitation ? { elicitation } : {} });

async function start(t: TestContext, confirm?: "always" | "never") {
  const odata = await fakeOData();
  t.after(odata.close);
  const sap = await fakeSap();
  t.after(() => { sap.server.close(); sap.server.closeAllConnections(); });
  const services = odata.services.map((service) => ({ ...service, ...(confirm ? { confirm } : {}) }));
  const all = await startUi(t, { systems: [{ alias: "ERP", description: "Finance", services, url: new URL(sap.url) }] });
  const { cookie } = await all.signInUi();
  await all.wish(cookie, "odata", { entities: [{ service: "ERP/orders", entity: "Order" }], read: true, write: true });
  await all.wish(cookie, "rule", { name: "R", people: ["anna@example.com"], tools: [tool, "ERP_*"] });
  const { access_token } = await all.signIn();
  const use = async (more: object = {}, args: object = { key: { Id: 7 }, etag: 'W/"1"' }) => {
    const response = await all.call(access_token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args, _meta: meta({}), ...more } });
    return ((await response.json()) as { result: Record<string, any> }).result;
  };
  const changes = () => odata.calls.filter(({ method }) => method !== "GET").length;
  const outcomes = () => all.log().filter((entry) => entry.tool).map(({ outcome }) => outcome);
  return { ...all, sap, access_token, use, changes, outcomes };
}

test("a change through OData waits for the answer of the person, and the answer counts once", async (t) => {
  const { use, changes, outcomes } = await start(t);
  const answer = (requestState: string, action = "accept") => ({ requestState, inputResponses: { confirm: { action, content: {} } } });
  const first = await use();
  assert.equal(first.resultType, "input_required");
  assert.equal(first.inputRequests.confirm.params.message, "Delete one row from Order in ERP: Finance? Key: Id = 7.");
  assert.equal((await use(answer("made-up"))).resultType, "input_required");
  assert.equal(changes(), 0);
  assert.deepEqual((await use(answer(first.requestState))).structuredContent, { done: true });
  const again = await use(answer(first.requestState));
  assert.equal(again.resultType, "input_required", "used up");
  const other = await use(answer(again.requestState), { key: { Id: 8 }, etag: 'W/"1"' });
  assert.equal(other.resultType, "input_required", "another row");
  assert.match((await use(answer(other.requestState, "decline"))).content[0].text, /^Nothing was changed, the person declined/);
  assert.match((await use({}, { key: { Id: "x" } })).content[0].text, /whole number/, "nobody is asked about a wrong input");
  assert.equal(changes(), 1);
  assert.deepEqual(outcomes(), ["question", "question", "started", "ok", "question", "question", "refused", "error"]);
});

test("who cannot ask changes without a question, unless the service demands one", async (t) => {
  const open = await start(t);
  assert.deepEqual((await open.use({ _meta: meta() })).structuredContent, { done: true });
  assert.deepEqual((await open.use({ _meta: meta({ url: {} }) })).structuredContent, { done: true }, "links are not supported");
  const always = await start(t, "always");
  assert.match((await always.use({ _meta: meta() })).content[0].text, /this client cannot ask/);
  assert.equal((await always.use({ _meta: undefined })).isError, true, "old clients");
  assert.equal(always.changes(), 0);
  assert.equal((await always.use()).resultType, "input_required");
  const never = await start(t, "never");
  assert.deepEqual((await never.use()).structuredContent, { done: true });
});

test("a question of SAP is not a success in the log, and a no is not an error", async (t) => {
  const { sap, call, access_token, log } = await start(t);
  const ask = async (more: object = {}) => (await call(access_token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ERP_release", arguments: {}, _meta: meta({}), ...more } })).json() as Promise<{ result: Record<string, any> }>;
  sap.state.call = { resultType: "input_required", inputRequests: {}, requestState: "Q1" };
  assert.equal((await ask()).result.requestState, "Q1");
  assert.equal(log().at(-1).outcome, "question");
  sap.state.call = { content: [{ type: "text", text: "Nothing was changed" }], isError: true };
  await ask({ requestState: "Q1", inputResponses: { confirm: { action: "decline" } } });
  assert.match(sap.calls.findLast(({ body }) => body.includes("tools/call"))!.body, /"requestState":"Q1","inputResponses":\{"confirm":\{"action":"decline"/);
  assert.deepEqual([log().at(-1).outcome, log().at(-1).reason], ["refused", "the person did not agree"]);
});

test("the official client shows the question and repeats the call itself", async (t) => {
  const { config, access_token, changes } = await start(t);
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: { form: {} } } });
  const asked: string[] = [];
  let action: "accept" | "decline" = "decline";
  client.setRequestHandler("elicitation/create", async ({ params }) => {
    asked.push(params.message);
    return action === "accept" ? { action, content: {} } : { action };
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${config.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${access_token}` } } }));
  t.after(() => client.close());
  const remove = () => client.callTool({ name: tool, arguments: { key: { Id: 7 }, etag: 'W/"1"' } });
  assert.equal((await remove()).isError, true);
  assert.equal(changes(), 0);
  action = "accept";
  assert.deepEqual((await remove()).structuredContent, { done: true });
  assert.deepEqual([changes(), asked.length], [1, 2]);
});

test("the log of the edge and SAP get the same trace ID", async (t) => {
  const { sap, call, access_token, log } = await start(t);
  const send = async (traceparent?: string) => {
    await call(access_token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ERP_show", arguments: {}, ...(traceparent ? { _meta: { traceparent } } : {}) } });
    const sent = JSON.parse(sap.calls.findLast(({ body }) => body.includes("tools/call"))!.body).params._meta.traceparent;
    assert.equal(log().at(-1).trace, sent);
    return sent as string;
  };
  const own = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  assert.equal(await send(own), own);
  assert.match(await send(), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.notEqual(await send("anything"), "anything");
});
