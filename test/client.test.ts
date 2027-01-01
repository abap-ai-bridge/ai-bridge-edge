// The official MCP client signs in and calls a tool, in the new protocol version and in the one before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { startAll } from "./fakes.ts";

for (const mode of ["auto", "legacy"] as const) {
  test(`official client, version negotiation ${mode}`, async (t) => {
    const all = await startAll();
    t.after(all.close);
    let verifier = "";
    let information: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
    let asked: URL | undefined;
    let tokens: Awaited<ReturnType<OAuthClientProvider["tokens"]>>;
    const provider: OAuthClientProvider = {
      redirectUrl: "http://localhost:3118/callback",
      clientMetadataUrl: "https://claude.ai/oauth/claude-code-client-metadata",
      clientMetadata: { client_name: "test", redirect_uris: ["http://localhost:3118/callback"] },
      clientInformation: () => information,
      saveClientInformation: (value) => void (information = value),
      state: () => "client-state",
      tokens: () => tokens,
      saveTokens: (value) => void (tokens = value),
      redirectToAuthorization: (url) => void (asked = url),
      saveCodeVerifier: (value) => void (verifier = value),
      codeVerifier: () => verifier,
    };
    const address = new URL(`${all.config.url}/mcp`);
    const connect = async () => {
      const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
      const transport = new StreamableHTTPClientTransport(address, { authProvider: provider });
      return { client, transport, ready: client.connect(transport) };
    };
    const first = await connect();
    await assert.rejects(first.ready, (error) => error instanceof UnauthorizedError || /unauthorized/i.test(String(error)));

    // What the browser does
    const page = await fetch(asked!);
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const id = /name="id" value="([^"]+)"/.exec(await page.text())![1]!;
    const consent = await fetch(`${all.config.url}/consent`, { method: "POST", redirect: "manual", headers: { cookie }, body: new URLSearchParams({ id, answer: "yes" }) });
    const atProvider = await fetch(consent.headers.get("location")!, { redirect: "manual" });
    const back = await fetch(atProvider.headers.get("location")!, { redirect: "manual", headers: { cookie } });
    await first.transport.finishAuth(new URL(back.headers.get("location")!).searchParams);

    const { client, ready } = await connect();
    await ready;
    t.after(() => client.close());
    assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), ["orders_of_111"]);
    const result = await client.callTool({ name: "orders_of_111", arguments: {} });
    assert.match(JSON.stringify(result.content), /secret data of 111/);
  });
}
