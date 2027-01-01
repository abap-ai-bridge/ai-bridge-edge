import { readFileSync } from "node:fs";

/** An MCP client that may ask for a sign-in. Its ID is the address of its published metadata. */
export type Client = { id: string; name: string; redirectUris: string[] };

export type Config = {
  /** Address of the edge as clients see it, without a slash at the end */
  url: string;
  host: string;
  port: number;
  tls?: { cert: Buffer; key: Buffer };
  issuer: string;
  clientId: string;
  clientSecret: string;
  sapUrl: URL;
  /** Certificate of the SAP system or of its issuer, for systems with a private certificate */
  sapCert?: string;
  sapTimeoutMs: number;
  /** E-mail addresses that may sign in, empty: everyone whom SAP accepts */
  people: string[];
  /** E-mail addresses that may use the web interface, empty: there is none */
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

  const addresses = (name: string): string[] => (env[name] ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);

  const own = address("EDGE_URL", required("EDGE_URL"));
  if (own.pathname !== "/" || own.search || own.hash) throw new Error("EDGE_URL must be an address without a path");
  const issuer = env.OIDC_ISSUER?.trim() || "https://accounts.google.com";
  address("OIDC_ISSUER", issuer);

  const cert = file("EDGE_TLS_CERT");
  const key = file("EDGE_TLS_KEY");
  if (!cert !== !key) throw new Error("EDGE_TLS_CERT and EDGE_TLS_KEY belong together");

  const log = env.EDGE_LOG?.trim() || "short";
  if (log !== "short" && log !== "full") throw new Error("EDGE_LOG must be short or full");

  const secret = file("OIDC_CLIENT_SECRET_FILE")?.toString("utf8").trim();
  return {
    url: own.origin,
    host: env.EDGE_HOST?.trim() || "127.0.0.1",
    port: number("EDGE_PORT", 8080, 65535),
    ...(cert && key ? { tls: { cert, key } } : {}),
    issuer,
    clientId: required("OIDC_CLIENT_ID"),
    clientSecret: secret || required("OIDC_CLIENT_SECRET"),
    sapUrl: address("SAP_URL", required("SAP_URL")),
    ...(env.SAP_CERT_FILE?.trim() ? { sapCert: readFileSync(env.SAP_CERT_FILE.trim(), "utf8") } : {}),
    sapTimeoutMs: number("SAP_TIMEOUT_SECONDS", 60, 600) * 1000,
    people: addresses("EDGE_PEOPLE"),
    admins: addresses("EDGE_ADMINS"),
    clients: [claudeCode, ...readClients(file("EDGE_CLIENTS_FILE"))],
    callsPerMinute: number("EDGE_CALLS_PER_MINUTE", 60, 100_000),
    sessionHours: number("EDGE_SESSION_HOURS", 168, 8760),
    log,
    logDays: number("EDGE_LOG_DAYS", 90, 3650),
    dataDir: env.EDGE_DATA?.trim() || "data",
  };
}

function readClients(content: Buffer | undefined): Client[] {
  if (!content) return [];
  const list: unknown = JSON.parse(content.toString("utf8"));
  if (!Array.isArray(list)) throw new Error("EDGE_CLIENTS_FILE must contain a list");
  return list.map((entry: Partial<Client> | null) => {
    const uris = entry?.redirectUris;
    if (!entry || typeof entry.id !== "string" || !entry.id || typeof entry.name !== "string" || !entry.name
      || !Array.isArray(uris) || !uris.length || !uris.every((uri) => typeof uri === "string" && URL.canParse(uri)))
      throw new Error("EDGE_CLIENTS_FILE: every entry needs id, name and redirectUris");
    return { id: entry.id, name: entry.name, redirectUris: uris };
  });
}
