import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Rules } from "../src/rules.ts";
import { startUi } from "./setup.ts";

const tools = ["orders", "release"].map((name) => ({ name, inputSchema: { type: "object" } }));
const rpc = (method: string, params?: object) => ({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });

test("a rule restricts its people at once and nobody else, and never adds a tool", async (t) => {
  const { signIn, signInUi, wish, call, provider, sap, log } = await startUi(t);
  sap.state.tools = tools;
  const { cookie } = await signInUi();
  const anna = (await signIn()).access_token;
  provider.person = { sub: "222", email: "Ben@Example.com" };
  const ben = (await signIn()).access_token;
  const names = async (token: string) => ((await (await call(token, rpc("tools/list"))).json()) as { result: { tools: { name: string }[] } }).result.tools.map(({ name }) => name);
  const use = async (token: string, name: string) => (await call(token, rpc("tools/call", { name }))).text();

  assert.deepEqual(await names(ben), ["orders", "release"]);
  const saved = (await (await wish(cookie, "rule", { name: "Readers", people: ["BEN@example.com"], tools: ["orders", "not_in_sap"] })).json()) as { id: string };
  assert.deepEqual(await names(ben), ["orders"], "a tool that SAP does not offer stays away");
  assert.deepEqual(await names(anna), ["orders", "release"]);
  const before = sap.calls.length;
  assert.match(await use(ben, "release"), /does not allow this tool/);
  assert.equal(sap.calls.length, before);
  assert.match(await use(ben, "orders"), /secret data of 222/);

  await wish(cookie, "rule", { id: saved.id, name: "Readers", people: ["ben@example.com"], tools: [] });
  assert.deepEqual(await names(ben), [], "a rule without tools allows nothing");
  await wish(cookie, "rule/delete", { id: saved.id });
  assert.deepEqual(await names(ben), ["orders", "release"]);
  const changes = log().filter(({ event }) => event.startsWith("rule"));
  assert.deepEqual(changes.map(({ event, person, rule }) => [event, person, rule.tools.length]), [
    ["rule-saved", "anna@example.com", 2], ["rule-saved", "anna@example.com", 0], ["rule-deleted", "anna@example.com", 0]]);
});

test("several rules of a person add up, a star stands for one system", () => {
  const folder = mkdtempSync(join(tmpdir(), "edge-"));
  const rules = new Rules(folder);
  rules.save({ name: "a", people: ["anna@example.com"], tools: ["EWM_*"] });
  rules.save({ name: "b", people: ["anna@example.com", "ben@example.com"], tools: ["ERP_orders"] });
  const again = new Rules(folder);
  const allowed = (person: string) => ["EWM_post", "EWM_read_all", "ERP_orders", "ERP_post", "EWMX_post", "EWMx"].filter((tool) => again.allows({ now: [person], ever: [person], hasAddress: true }, tool));
  assert.deepEqual(allowed("anna@example.com"), ["EWM_post", "EWM_read_all", "ERP_orders"]);
  assert.deepEqual(allowed("ben@example.com"), ["ERP_orders"]);
  assert.equal(allowed("carl@example.com").length, 6);
});

test("a block is stronger than a rule", async (t) => {
  const { signIn, signInUi, wish, call, sap } = await startUi(t);
  sap.state.tools = tools;
  const { cookie } = await signInUi();
  const { access_token } = await signIn();
  await wish(cookie, "rule", { name: "r", people: ["anna@example.com"], tools: ["orders"] });
  await wish(cookie, "block", { tools: ["orders"], blocked: true });
  assert.match(await (await call(access_token, rpc("tools/call", { name: "orders" }))).text(), /blocked/);
});

test("wrong rules are not saved, and a damaged file stops the start", async (t) => {
  const { signInUi, wish, get, config } = await startUi(t);
  const { cookie } = await signInUi();
  const good = { name: "r", people: ["a@example.com"], tools: ["orders"] };
  for (const change of [{ name: " " }, { people: [] }, { people: ["a b"] }, { people: "a" }, { tools: ["*"] }, { tools: ["a_b_*"] }, { tools: undefined }, { id: 1 }])
    assert.equal((await wish(cookie, "rule", { ...good, ...change })).status, 400, JSON.stringify(change));
  assert.equal((await wish(cookie, "rule", { ...good, id: "gone" })).status, 404);
  assert.equal((await wish(cookie, "rule", good, { origin: "https://evil.example" })).status, 403);
  assert.deepEqual(await (await get("/ui/api/rules", { cookie })).json(), []);
  for (const content of ["[", "{}", '[{"id":"1","name":"r","people":[]}]']) {
    writeFileSync(join(config.dataDir, "rules.json"), content);
    assert.throws(() => new Rules(config.dataDir), /damaged/);
  }
});
