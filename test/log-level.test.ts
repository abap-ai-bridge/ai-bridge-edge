import assert from "node:assert/strict";
import { test } from "node:test";
import { setup } from "./setup.ts";

const tool = (name: string, readOnlyHint: boolean, level?: string) => ({
  name, inputSchema: {}, annotations: { readOnlyHint }, ...(level ? { _meta: { "io.github.abap-ai-bridge/log": level } } : {}),
});

test("SAP decides per tool how much the edge logs", async (t) => {
  const { signIn, call, sap, log } = await setup(t);
  sap.state.tools = [tool("full", true, "full"), tool("short", true, "short"), tool("quiet", true, "none"), tool("quiet_write", false, "none"), tool("unset", true)];
  const { access_token } = await signIn();
  const use = (name: string) => call(access_token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { customer: "17" } } });
  for (const name of ["full", "short", "quiet", "quiet_write", "unset", "unlisted"]) assert.equal((await use(name)).status, 200);
  const entries = () => log().filter(({ event }) => event === "call").map(({ tool, outcome, arguments: args }) => [tool, outcome, args !== undefined]);
  assert.deepEqual(entries(), [["full", "ok", true], ["short", "ok", false], ["quiet_write", "ok", false], ["unset", "ok", false], ["unlisted", "ok", false]]);
  assert.equal(sap.calls.filter(({ body }) => body.includes("tools/list")).length, 1, "one list is enough for all of them");
  Object.assign(sap.state, { status: 500, html: true });
  await use("quiet");
  assert.deepEqual(entries().at(-1), ["quiet", "error", false], "errors are always logged");
});

test("a change in SAP arrives after some minutes", async (t) => {
  const { signIn, call, sap, log } = await setup(t, { log: "full" });
  sap.state.tools = [tool("orders", true, "full")];
  const { access_token } = await signIn();
  await call(access_token);
  sap.state.tools = [tool("orders", true, "short")];
  await call(access_token);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 6 * 60_000);
  await call(access_token);
  assert.deepEqual(log().filter(({ event }) => event === "call").map(({ arguments: args }) => args !== undefined), [true, true, false]);
});
