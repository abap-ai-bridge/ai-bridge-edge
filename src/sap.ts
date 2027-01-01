import { X509Certificate } from "node:crypto";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import { checkServerIdentity, DEFAULT_CIPHERS } from "node:tls";
import type { SystemConfig } from "./config.ts";

// Everything else stays in the edge, above all cookies and the token of the client
const forwarded = ["content-type", "accept", "mcp-protocol-version", "mcp-method", "mcp-name"];

/** Calls one SAP system as the signed-in person */
export class SapSystem {
  readonly alias: string;
  readonly description: string;
  /** The access point of the ABAP AI Bridge, if the system has one */
  readonly url: URL | undefined;
  readonly #timeoutMs: number;
  readonly #agent: Agent;

  constructor({ alias, description, url, cert, allowWeakKey = false }: SystemConfig, timeoutMs: number) {
    this.alias = alias;
    this.description = description;
    this.url = url;
    this.#timeoutMs = timeoutMs;
    this.#agent = new Agent({ keepAlive: true, ...trust(cert, allowWeakKey) });
    if (allowWeakKey) console.warn(`${alias || "SAP"}: the certificate may have a weak key. Use this only for test systems and give them a new certificate.`);
  }

  get label(): string {
    return this.description ? `${this.alias}: ${this.description}` : this.alias;
  }

  send(headers: IncomingHttpHeaders, body: Buffer, idToken: string, timeoutMs = this.#timeoutMs): Promise<IncomingMessage> {
    const own: Record<string, string | number> = { authorization: `Bearer ${idToken}`, "content-length": body.length };
    for (const name of forwarded) {
      const value = headers[name];
      if (typeof value === "string") own[name] = value;
    }
    return this.request(this.url!, { method: "POST", headers: own, body, timeoutMs });
  }

  /** Redirects are not followed, the sign-in of the person goes only to the address from the settings */
  request(url: URL, { method, headers, body, timeoutMs = this.#timeoutMs }: { method: string; headers: Record<string, string | number>; body?: Buffer | string | undefined; timeoutMs?: number }): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const options = { method, headers, signal: AbortSignal.timeout(Math.min(timeoutMs, this.#timeoutMs)) };
      const call = url.protocol === "https:" ? httpsRequest(url, { ...options, agent: this.#agent }) : httpRequest(url, options);
      call.on("response", resolve);
      call.on("error", reject);
      call.end(body);
    });
  }
}

/**
 * A given certificate replaces the public ones. If it is the one of the system itself, its host name does not
 * have to match: test systems are often called by another name than their certificate has.
 * With a weak key only this one certificate counts, never one that it has issued.
 */
function trust(pem: string | undefined, allowWeakKey: boolean): object {
  if (!pem) return {};
  const pinned = new X509Certificate(pem).fingerprint256;
  return {
    ca: pem,
    allowPartialTrustChain: true,
    ...(allowWeakKey ? { ciphers: `${DEFAULT_CIPHERS}:@SECLEVEL=1` } : {}),
    checkServerIdentity: (host: string, cert: Parameters<typeof checkServerIdentity>[1]) => {
      if (cert.fingerprint256 === pinned) return undefined;
      return allowWeakKey ? new Error("The system has another certificate than the one in the settings") : checkServerIdentity(host, cert);
    },
  };
}
