import { readFileSync } from "node:fs";
import { isObject } from "./json.ts";

/** An MCP client that may ask for a sign-in. Its ID is the address of its published metadata. */
export type Client = { id: string; name: string; redirectUris: string[] };

/** An OData service, V2 or V4 */
/** confirm: does a person have to agree before a change? Initially only if the client can ask. */
export type ServiceConfig = { name: string; description: string; url: URL; confirm?: "always" | "never" };

/** One SAP system with an access point of the ABAP AI Bridge, OData services or both */
export type SystemConfig = {
  /** In front of every tool name, empty: the only system, names stay as they are */
  alias: string;
  /** What the system is for, people and models read it */
  description: string;
  /** The access point, undefined: a system without the ABAP AI Bridge */
  url?: URL;
  services: ServiceConfig[];
  /** Certificate of the SAP system or of its issuer, for systems with a private certificate */
  cert?: string;
  /** Accept this certificate although its key is too short for today's rules */
  allowWeakKey?: boolean;
};

export type Config = {
  /** Address of the edge as clients see it, without a slash at the end */
  url: string;
  host: string;
  port: number;
  tls?: { cert: Buffer; key: Buffer };
  issuer: string;
  /** Claim with the ID of the account. Microsoft Entra ID has the same `oid` for every app, its `sub` differs. */
  idClaim: "sub" | "oid";
  clientId: string;
  clientSecret: string;
  systems: SystemConfig[];
  sapTimeoutMs: number;
  /** Requests come through a reverse proxy that adds X-Forwarded-For */
  behindProxy: boolean;
  /** Addresses or account IDs (`sub:`) that may sign in, empty: everyone whom SAP accepts */
  people: string[];
  /** Addresses or account IDs that may use the web interface, empty: there is none */
  admins: string[];
  clients: Client[];
  callsPerMinute: number;
  sessionHours: number;
  log: "short" | "full";
  logDays: number;
  dataDir: string;
};

// Published by Anthropic, see "Callback URLs" in https://claude.com/docs/connectors/building/authentication
const claudeCode: Client = {
  id: "https://claude.ai/oauth/claude-code-client-metadata",
  name: "Claude Code",
  redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
};

export const isLoopback = (url: URL): boolean => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

type Env = Record<string, string | undefined>;

export function readConfig(env: Env): Config {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value || value.includes("<")) throw new Error(`${name} is missing`);
    return value;
  };
  const number = (name: string, initial: number, max: number): number => {
    const value = Number(env[name]?.trim() || initial);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
    return value;
  };
  // Tokens travel over these connections, so plain HTTP is only allowed on the own computer
  const address = (name: string, value: string): URL => {
    if (!URL.canParse(value)) throw new Error(`${name} is not an address`);
    const url = new URL(value);
    if (url.username || url.password) throw new Error(`${name} must not contain a user or password`);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url)))
      throw new Error(`${name} must start with https://, http:// is only allowed for localhost`);
    return url;
  };
  const file = (name: string): Buffer | undefined => (env[name]?.trim() ? readFileSync(env[name].trim()) : undefined);

  const names = (name: string): string[] => {
    const list = (env[name] ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    const wrong = list.find((entry) => !/^(sub:[^\s<>]+|[^\s<>@]+@[^\s<>@]+|\*)$/.test(entry));
    if (wrong) throw new Error(`${name}: ${wrong} is neither an e-mail address nor an account ID with sub: in front`);
    return list;
  };

  const yesNo = (name: string): boolean => {
    const value = env[name]?.trim() || "no";
    if (value !== "yes" && value !== "no") throw new Error(`${name} must be yes or no`);
    return value === "yes";
  };

  const own = address("EDGE_URL", required("EDGE_URL"));
  if (own.pathname !== "/" || own.search || own.hash) throw new Error("EDGE_URL must be an address without a path");
  const issuer = env.OIDC_ISSUER?.trim() || "https://accounts.google.com";
  address("OIDC_ISSUER", issuer);

  const cert = file("EDGE_TLS_CERT");
  const key = file("EDGE_TLS_KEY");
  if (!cert !== !key) throw new Error("EDGE_TLS_CERT and EDGE_TLS_KEY belong together");

  const log = env.EDGE_LOG?.trim() || "short";
  if (log !== "short" && log !== "full") throw new Error("EDGE_LOG must be short or full");

  const list = file("EDGE_SYSTEMS_FILE");
  if (list && env.SAP_URL?.trim()) throw new Error("Use either SAP_URL or EDGE_SYSTEMS_FILE");
  const systems = (list ? readList(list, "EDGE_SYSTEMS_FILE") : [{
    alias: env.SAP_ALIAS?.trim(), description: env.SAP_DESCRIPTION?.trim(), url: required("SAP_URL"), certFile: env.SAP_CERT_FILE?.trim(), allowWeakKey: yesNo("SAP_ALLOW_WEAK_KEY"), odata: undefined,
  }]).map((entry, index, { length }): SystemConfig => {
    const where = list ? `EDGE_SYSTEMS_FILE, system ${index + 1}` : "SAP_URL";
    const { alias, description, url, certFile, allowWeakKey = false } = entry;
    for (const value of [alias, description, url, certFile]) if (value !== undefined && typeof value !== "string") throw new Error(`${where}: only texts are allowed`);
    if (typeof allowWeakKey !== "boolean") throw new Error(`${where}: allowWeakKey must be true or false`);
    if (allowWeakKey && !certFile) throw new Error(`${where}: a weak key is only allowed together with the certificate of the system`);
    if (alias && !/^[A-Za-z][A-Za-z0-9-]{0,15}$/.test(alias as string)) throw new Error(`${where}: an alias has up to 16 letters, digits or hyphens and starts with a letter`);
    if (!alias && length > 1) throw new Error(`${where}: with several systems everyone needs an alias`);
    const services = readServices(entry.odata, where, address);
    if (!url && !services.length) throw new Error(`${where}: url or odata is missing`);
    return {
      alias: (alias as string) || "", description: (description as string) || "", services, ...(url ? { url: address(where, url as string) } : {}),
      ...(certFile ? { cert: readFileSync(certFile as string, "utf8") } : {}), ...(allowWeakKey ? { allowWeakKey } : {}),
    };
  });
  if (!systems.length) throw new Error("EDGE_SYSTEMS_FILE is empty");
  if (new Set(systems.map(({ alias }) => alias.toLowerCase())).size < systems.length) throw new Error("EDGE_SYSTEMS_FILE: every alias must be different");

  const people = names("EDGE_PEOPLE");
  const idClaim = env.OIDC_ID_CLAIM?.trim() || "sub";
  if (idClaim !== "sub" && idClaim !== "oid") throw new Error("OIDC_ID_CLAIM must be sub or oid");
  // At an address for others everybody with an account at the provider could sign in
  if (!people.length && !isLoopback(own)) throw new Error("EDGE_PEOPLE is missing: who may sign in? * stands for everyone whom SAP accepts");

  const secret = file("OIDC_CLIENT_SECRET_FILE")?.toString("utf8").trim();
  return {
    url: own.origin,
    host: env.EDGE_HOST?.trim() || "127.0.0.1",
    port: number("EDGE_PORT", 8080, 65535),
    ...(cert && key ? { tls: { cert, key } } : {}),
    issuer,
    idClaim,
    clientId: required("OIDC_CLIENT_ID"),
    clientSecret: secret || required("OIDC_CLIENT_SECRET"),
    systems,
    sapTimeoutMs: number("SAP_TIMEOUT_SECONDS", 60, 600) * 1000,
    behindProxy: yesNo("EDGE_BEHIND_PROXY"),
    people: people.includes("*") ? [] : people,
    admins: names("EDGE_ADMINS"),
    clients: [claudeCode, ...readClients(file("EDGE_CLIENTS_FILE"))],
    callsPerMinute: number("EDGE_CALLS_PER_MINUTE", 60, 100_000),
    sessionHours: number("EDGE_SESSION_HOURS", 168, 8760),
    log,
    logDays: number("EDGE_LOG_DAYS", 90, 3650),
    dataDir: env.EDGE_DATA?.trim() || "data",
  };
}

function readList(content: Buffer, name: string): Record<string, unknown>[] {
  const list: unknown = JSON.parse(content.toString("utf8"));
  if (!Array.isArray(list) || !list.every(isObject)) throw new Error(`${name} must contain a list of objects`);
  return list;
}

function readServices(value: unknown, where: string, address: (name: string, value: string) => URL): ServiceConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isObject)) throw new Error(`${where}: odata must be a list of objects`);
  const services = value.map(({ name, description = "", url, confirm }): ServiceConfig => {
    if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,15}$/.test(name)) throw new Error(`${where}: the name of an OData service has up to 16 letters and digits and starts with a letter`);
    if (typeof description !== "string" || typeof url !== "string") throw new Error(`${where}: the OData service ${name} needs a url`);
    if (confirm !== undefined && confirm !== "always" && confirm !== "never") throw new Error(`${where}: confirm of the OData service ${name} must be "always" or "never"`);
    return { name, description, url: address(`${where}, ${name}`, url), ...(confirm ? { confirm } : {}) };
  });
  if (new Set(services.map(({ name }) => name.toLowerCase())).size < services.length) throw new Error(`${where}: every OData service needs another name`);
  return services;
}

const isSafeRedirect = (uri: unknown): boolean => typeof uri === "string" && URL.canParse(uri) && (new URL(uri).protocol !== "http:" || isLoopback(new URL(uri)));

function readClients(content: Buffer | undefined): Client[] {
  if (!content) return [];
  return readList(content, "EDGE_CLIENTS_FILE").map((entry) => {
    const uris = entry.redirectUris;
    if (typeof entry.id !== "string" || !entry.id || typeof entry.name !== "string" || !entry.name
      || !Array.isArray(uris) || !uris.length || !uris.every(isSafeRedirect))
      throw new Error("EDGE_CLIENTS_FILE: every entry needs id, name and redirectUris, and these start with https:// or belong to this computer");
    return { id: entry.id, name: entry.name, redirectUris: uris };
  });
}
