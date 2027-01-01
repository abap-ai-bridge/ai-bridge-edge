import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";
import { SapSystem } from "../src/sap.ts";

const base = { EDGE_URL: "http://localhost:8080", OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s", SAP_URL: "https://sap.example.com/sap" };

function certificate(type = ["ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"]): { key: string; cert: string } {
  const folder = mkdtempSync(join(tmpdir(), "edge-tls-"));
  const [key, cert] = [join(folder, "key"), join(folder, "cert")];
  execFileSync("openssl", ["req", "-x509", "-newkey", ...type, "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=vhcala4hci"], { stdio: "ignore" });
  return { key, cert };
}

test("a private certificate is accepted only if it was given, the token is not sent before", async (t) => {
  const [own, other] = [certificate(), certificate()];
  const seen: (string | undefined)[] = [];
  const server = createServer({ key: readFileSync(own.key), cert: readFileSync(own.cert) }, (request, response) => {
    seen.push(request.headers.authorization);
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const SAP_URL = `https://localhost:${(server.address() as AddressInfo).port}/sap`;
  const send = (SAP_CERT_FILE?: string) => new SapSystem(readConfig({ ...base, SAP_URL, SAP_CERT_FILE }).systems[0]!, 5_000).send({}, Buffer.from("{}"), "token");
  await assert.rejects(send());
  await assert.rejects(send(other.cert));
  assert.deepEqual(seen, []);
  assert.equal((await send(own.cert)).statusCode, 200);
  assert.deepEqual(seen, ["Bearer token"]);
});

test("a weak key is accepted only if it is allowed, and only in exactly this certificate", async (t) => {
  const [own, other] = [certificate(["rsa:1024"]), certificate(["rsa:1024"])];
  let calls = 0;
  const server = createServer({ key: readFileSync(own.key), cert: readFileSync(own.cert), ciphers: "DEFAULT@SECLEVEL=0" }, (_, response) => {
    calls++;
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const SAP_URL = `https://localhost:${(server.address() as AddressInfo).port}/sap`;
  const send = (SAP_CERT_FILE: string, SAP_ALLOW_WEAK_KEY?: string) =>
    new SapSystem(readConfig({ ...base, SAP_URL, SAP_CERT_FILE, SAP_ALLOW_WEAK_KEY }).systems[0]!, 5_000).send({}, Buffer.from("{}"), "token");
  await assert.rejects(send(own.cert), /key too weak/);
  await assert.rejects(send(other.cert, "yes"));
  assert.equal(calls, 0);
  assert.equal((await send(own.cert, "yes")).statusCode, 200);
  assert.throws(() => readConfig({ ...base, SAP_ALLOW_WEAK_KEY: "yes" }), /together with the certificate/);
});

test("settings that would send tokens in clear text or are incomplete stop the start", () => {
  for (const change of [
    { EDGE_URL: "http://edge.example.com" }, { EDGE_URL: "https://edge.example.com/path" }, { SAP_URL: "http://sap.example.com/sap" },
    { SAP_URL: "https://user:pass@sap.example.com/sap" }, { OIDC_ISSUER: "http://login.example.com" }, { OIDC_CLIENT_ID: "" },
    { OIDC_CLIENT_ID: "<client ID>" }, { EDGE_LOG: "none" }, { EDGE_CALLS_PER_MINUTE: "0" },
  ]) assert.throws(() => readConfig({ ...base, ...change }), Error, JSON.stringify(change));
  assert.equal(readConfig(base).issuer, "https://accounts.google.com");
});
