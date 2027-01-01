import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Config } from "../src/config.ts";
import { startAll } from "./fakes.ts";

const clientId = "https://claude.ai/oauth/claude-code-client-metadata";
const redirectUri = "http://localhost:3118/callback";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

export async function setup(t: TestContext, change: Partial<Config> = {}) {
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

/** With the web interface, Anna may use it */
export async function startUi(t: TestContext, change: Partial<Config> = {}) {
  const all = await setup(t, { admins: ["anna@example.com"], ...change });
  const { get, fromProvider, url, config } = all;
  const signInUi = async () => {
    const begin = await get("/ui/");
    const cookie = begin.headers.get("set-cookie")!.split(";")[0]!;
    const back = await fromProvider(begin.headers.get("location")!);
    const done = await get(back.pathname + back.search, { cookie });
    return { location: done.headers.get("location"), cookie: done.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const wish = (cookie: string, path: string, body: object, headers: Record<string, string> = {}) => fetch(`${url}/ui/api/${path}`, {
    method: "POST", headers: { cookie, origin: config.url, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { ...all, signInUi, wish };
}
