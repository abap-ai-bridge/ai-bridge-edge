import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Config } from "../src/config.ts";
import { fakeSap } from "./fakes.ts";
import { startUi } from "./setup.ts";

const uri = "skill://check-orders/SKILL.md";
const page = "ui://abap-ai-bridge/table";
const entry = { uri, frontmatter: { name: "check-orders", description: "Late orders" }, resources: [{ uri, digest: "sha256:abc", size: 7 }] };
const rpc = (method: string, params?: object) => ({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
const more = {
  "server/discover": { supportedVersions: ["2026-07-28"], capabilities: { tools: {}, resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } } },
  "skills/list": { skills: [entry], ttlMs: 1000 },
  "skills/get": { skill: entry },
  "resources/list": { resources: [] },
  "resources/read": { contents: [{ uri, mimeType: "text/markdown", text: "# Steps" }] },
  "prompts/list": { prompts: [{ name: "check-orders" }] },
  "prompts/get": { messages: [] },
};

async function start(t: TestContext, change: Partial<Config> = {}) {
  const all = await startUi(t, change);
  const { access_token } = await all.signIn();
  const call = async (method: string, params?: object, headers?: Record<string, string>) => (await all.call(access_token, rpc(method, params), headers)).json() as Promise<any>;
  return { ...all, ask: call };
}

async function two(t: TestContext) {
  const [ewm, erp] = [await fakeSap(), await fakeSap()];
  t.after(() => [ewm, erp].forEach(({ server }) => { server.close(); server.closeAllConnections(); }));
  for (const sap of [ewm, erp]) Object.assign(sap.state, { more, tools: [{ name: "orders", inputSchema: {}, _meta: { ui: { resourceUri: page }, other: 1 } }] });
  const all = await start(t, { systems: [
    { alias: "EWM", description: "", services: [], url: new URL(ewm.url) }, { alias: "erp", description: "", services: [], url: new URL(erp.url) }] });
  return { ...all, ewm, erp };
}

test("one system: skills and pages pass unchanged", async (t) => {
  const { ask, sap, log } = await start(t);
  sap.state.more = more;
  assert.deepEqual((await ask("skills/list")).result.skills, [entry]);
  assert.deepEqual((await ask("resources/read", { uri }, { "mcp-name": uri })).result, more["resources/read"]);
  assert.equal(sap.calls.at(-1)!.headers["mcp-name"], uri);
  assert.deepEqual([log().at(-1).method, log().at(-1).target], ["resources/read", uri]);
  const read = sap.calls.length;
  assert.equal((await ask("resources/read", { uri }, { "mcp-name": page })).error.code, -32020);
  assert.match((await ask("resources/subscribe", { uri })).error.message, /not found/);
  assert.equal(sap.calls.length, read, "nothing reached SAP");
});

test("several systems: every address leads back to its system, the texts stay untouched", async (t) => {
  const { ask, ewm, erp } = await two(t);
  const { skills } = (await ask("skills/list")).result;
  const own = "skill://erp/check-orders/SKILL.md";
  assert.deepEqual(skills.map((skill: typeof entry) => skill.uri), ["skill://EWM/check-orders/SKILL.md", own]);
  assert.deepEqual(skills[1], { ...entry, uri: own, resources: [{ ...entry.resources[0], uri: own }] });
  const before = ewm.calls.length;
  assert.deepEqual((await ask("resources/read", { uri: own }, { "mcp-name": own })).result.contents, [{ uri: own, mimeType: "text/markdown", text: "# Steps" }]);
  assert.equal(JSON.parse(erp.calls.at(-1)!.body).params.uri, uri);
  assert.equal(erp.calls.at(-1)!.headers["mcp-name"], uri);
  assert.equal((await ask("skills/get", { uri: own })).result.skill.uri, own);
  assert.equal(ewm.calls.length, before, "only one system was asked");
  const [tool] = (await ask("tools/list")).result.tools;
  assert.deepEqual(tool._meta, { ui: { resourceUri: "ui://EWM/abap-ai-bridge/table" }, other: 1 });
  assert.deepEqual((await ask("prompts/list")).result.prompts.map(({ name }: { name: string }) => name), ["EWM_check-orders", "erp_check-orders"]);
  await ask("prompts/get", { name: "erp_check-orders" });
  assert.equal(JSON.parse(erp.calls.at(-1)!.body).params.name, "check-orders");
  for (const wrong of [uri, "skill://ERP/check-orders/SKILL.md", "check-orders", 1]) assert.equal((await ask("resources/read", { uri: wrong })).error.code, -32602, String(wrong));
});

test("calls in the background: the number leads back to its system, waiting is not logged", async (t) => {
  const { ask, ewm, erp, log } = await two(t);
  const task = { taskId: "T1", status: "working", ttlMs: 1000 };
  erp.state.call = { resultType: "task", ...task };
  erp.state.more = { ...more, "tasks/get": task, "tasks/cancel": {} };
  assert.equal((await ask("tools/call", { name: "erp_orders", _meta: { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } } })).result.taskId, "erp_T1");
  assert.ok(erp.calls.some(({ body }) => body.includes("tools/call") && body.includes("modelcontextprotocol/tasks")), "SAP hears what the client can do");
  assert.deepEqual([log().at(-1).outcome, log().at(-1).tool], ["started", "erp_orders"]);
  const [before, lines] = [ewm.calls.length, log().length];
  assert.equal((await ask("tasks/get", { taskId: "erp_T1" }, { "mcp-name": "erp_T1" })).result.taskId, "erp_T1");
  assert.equal(JSON.parse(erp.calls.at(-1)!.body).params.taskId, "T1");
  assert.equal(erp.calls.at(-1)!.headers["mcp-name"], "T1");
  assert.equal(log().length, lines);
  erp.state.more = { ...erp.state.more, "tasks/get": { ...task, status: "completed", result: { content: [] } } };
  assert.equal((await ask("tasks/get", { taskId: "erp_T1" })).result.status, "completed");
  assert.deepEqual([log().length, log().at(-1).target], [lines + 1, "erp_T1"]);
  assert.ok((await ask("tasks/cancel", { taskId: "erp_T1" })).result);
  assert.match((await ask("tasks/get", { taskId: "T1" })).error.message, /Unknown task/);
  assert.equal(ewm.calls.length, before);
});

test("an older system beside a new one: its tools stay, the skills of the other one are offered", async (t) => {
  const { ask, ewm } = await two(t);
  ewm.state.more = { "server/discover": { capabilities: { tools: {} } }, "skills/list": undefined };
  assert.deepEqual(Object.keys((await ask("server/discover")).result.capabilities), ["tools", "resources", "extensions"]);
  assert.equal((await ask("skills/list")).result.skills.length, 1);
});

test("without a tool of a system in the rules there are no skills of it either", async (t) => {
  const { ask, erp, signInUi, wish } = await two(t);
  const { cookie } = await signInUi();
  assert.equal((await wish(cookie, "rule", { name: "Warehouse", people: ["anna@example.com"], tools: ["EWM_orders"] })).status, 200);
  assert.deepEqual((await ask("skills/list")).result.skills.map((skill: typeof entry) => skill.uri), ["skill://EWM/check-orders/SKILL.md"]);
  const before = erp.calls.length;
  assert.equal((await ask("resources/read", { uri: "skill://erp/check-orders/SKILL.md" })).error.code, -32602);
  assert.equal(erp.calls.length, before);
  assert.ok((await ask("resources/read", { uri: "skill://EWM/check-orders/SKILL.md" })).result);
});
