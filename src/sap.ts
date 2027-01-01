import { X509Certificate } from "node:crypto";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";
import type { SystemConfig } from "./config.ts";

// Everything else stays in the edge, above all cookies and the token of the client
const forwarded = ["content-type", "accept", "mcp-protocol-version", "mcp-method", "mcp-name"];

/** Calls the ABAP AI Bridge as the signed-in person */
export class SapSystem {
  readonly alias: string;
  readonly description: string;
  readonly url: URL;
  readonly #timeoutMs: number;
  readonly #agent: Agent | undefined;

  constructor({ alias, description, url, cert }: SystemConfig, timeoutMs: number) {
    this.alias = alias;
    this.description = description;
    this.url = url;
    this.#timeoutMs = timeoutMs;
    if (url.protocol === "https:") this.#agent = new Agent({ keepAlive: true, ...trust(cert) });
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
    return new Promise((resolve, reject) => {
      const options = { method: "POST", headers: own, signal: AbortSignal.timeout(Math.min(timeoutMs, this.#timeoutMs)) };
      const call = this.#agent ? httpsRequest(this.url, { ...options, agent: this.#agent }) : httpRequest(this.url, options);
      call.on("response", resolve);
      call.on("error", reject);
      call.end(body);
    });
  }
}

/**
 * A given certificate replaces the public ones. If it is the one of the system itself, its host name does not
 * have to match: test systems are often called by another name than their certificate has.
 */
function trust(pem: string | undefined): object {
  if (!pem) return {};
  const pinned = new X509Certificate(pem).fingerprint256;
  return {
    ca: pem,
    allowPartialTrustChain: true,
    checkServerIdentity: (host: string, cert: Parameters<typeof checkServerIdentity>[1]) =>
      cert.fingerprint256 === pinned ? undefined : checkServerIdentity(host, cert),
  };
}
