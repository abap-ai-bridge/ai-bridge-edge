import { isLoopback, type Client, type Config } from "./config.ts";
import { type Identity, type IdentityProvider, SignInExpired } from "./oidc.ts";
import { ExpiringMap, randomToken, sha256 } from "./store.ts";

/** Answer of the token endpoint, or an error that the client understands */
export class OAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type Request = { client: Client; redirectUri: string; challenge: string; state?: string };
type Pending = Request & { browser: string; nonce: string; verifier: string; confirmed: boolean };
type Code = Request & { session: Session };
export type Session = {
  client: Client;
  identity: Identity;
  ends: number;
  revoked: boolean;
  refreshing?: Promise<Identity>;
};
type RefreshToken = { session: Session; replacedAt?: number };

const pendingMs = 10 * 60_000;
const codeMs = 60_000;
const accessMs = 60 * 60_000;
// Several windows of a client can refresh at the same moment
const reuseGraceMs = 30_000;

/** Authorization server towards MCP clients. All state is in memory, a restart asks everyone to sign in again. */
export class AuthorizationServer {
  readonly #config: Config;
  readonly #provider: IdentityProvider;
  readonly #pending = new ExpiringMap<Pending>(1_000);
  readonly #codes = new ExpiringMap<Code>(1_000);
  readonly #access = new ExpiringMap<Session>(20_000);
  readonly #refresh = new ExpiringMap<RefreshToken>(20_000);

  constructor(config: Config, provider: IdentityProvider) {
    this.#config = config;
    this.#provider = provider;
  }

  get resource(): string {
    return `${this.#config.url}/mcp`;
  }

  get resourceMetadataUrl(): string {
    return `${this.#config.url}/.well-known/oauth-protected-resource/mcp`;
  }

  resourceMetadata(): object {
    return { resource: this.resource, authorization_servers: [this.#config.url], bearer_methods_supported: ["header"], resource_name: "ABAP AI Bridge" };
  }

  serverMetadata(): object {
    const { url } = this.#config;
    return {
      issuer: url,
      authorization_endpoint: `${url}/authorize`,
      token_endpoint: `${url}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** Step 1: the client sends the browser here. Errors stay on the page, only a checked address gets a redirect. */
  start(query: URLSearchParams, browser: string): { id: string; client: Client; redirectHost: string } {
    const client = this.#config.clients.find((entry) => entry.id === query.get("client_id"));
    if (!client) throw new OAuthError("invalid_client", "Unknown client");
    const redirectUri = query.get("redirect_uri") ?? "";
    if (!allowsRedirect(client, redirectUri)) throw new OAuthError("invalid_request", "Unknown redirect address");
    const challenge = query.get("code_challenge") ?? "";
    if (query.get("response_type") !== "code" || query.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge))
      throw new OAuthError("invalid_request", "Code flow with PKCE (S256) is required");
    this.#checkResource(query);
    const id = randomToken();
    const state = query.get("state");
    this.#pending.set(id, {
      client, redirectUri, challenge, browser, nonce: randomToken(), verifier: randomToken(), confirmed: false,
      ...(state === null ? {} : { state }),
    }, pendingMs);
    return { id, client, redirectHost: new URL(redirectUri).host };
  }

  /** Step 2: the person has agreed on our page, continue at the identity provider */
  async confirm(id: string, browser: string): Promise<string> {
    const pending = this.#own(id, browser);
    pending.confirmed = true;
    return this.#provider.authorizationUrl({ state: id, nonce: pending.nonce, verifier: pending.verifier });
  }

  cancel(id: string, browser: string): string {
    const pending = this.#own(id, browser);
    this.#pending.delete(id);
    return this.#back(pending, { error: "access_denied" });
  }

  /** Step 3: the provider sends the browser back */
  async finish(query: URLSearchParams, browser: string): Promise<{ location: string; session?: Session }> {
    const id = query.get("state") ?? "";
    const pending = this.#own(id, browser);
    if (!pending.confirmed) throw new OAuthError("invalid_request", "The sign-in was not confirmed");
    this.#pending.delete(id);
    const providerCode = query.get("code");
    if (!providerCode) return { location: this.#back(pending, { error: "access_denied" }) };
    const identity = await this.#provider.signIn(providerCode, pending.verifier, pending.nonce);
    const { people } = this.#config;
    if (people.length && !people.includes(identity.email)) return { location: this.#back(pending, { error: "access_denied" }) };
    const session: Session = { client: pending.client, identity, ends: Date.now() + this.#config.sessionHours * 3_600_000, revoked: false };
    const code = randomToken();
    this.#codes.set(sha256(code), { ...pending, session }, codeMs);
    return { location: this.#back(pending, { code }), session };
  }

  token(form: URLSearchParams): object {
    this.#checkResource(form);
    if (form.get("grant_type") === "authorization_code") return this.#redeem(form);
    if (form.get("grant_type") === "refresh_token") return this.#renew(form);
    throw new OAuthError("unsupported_grant_type", "Only authorization_code and refresh_token");
  }

  session(accessToken: string): Session | undefined {
    const session = this.#access.get(sha256(accessToken));
    return session && isAlive(session) ? session : undefined;
  }

  /** ID token for SAP, renewed shortly before it expires */
  async idToken(session: Session): Promise<string> {
    if (session.identity.expires - Date.now() > 120_000) return session.identity.idToken;
    session.refreshing ??= this.#provider.refresh(session.identity).finally(() => delete session.refreshing);
    try {
      session.identity = await session.refreshing;
    } catch (error) {
      if (error instanceof SignInExpired) session.revoked = true;
      throw error;
    }
    return session.identity.idToken;
  }

  #redeem(form: URLSearchParams): object {
    const code = this.#codes.take(sha256(form.get("code") ?? ""));
    if (!code || code.client.id !== form.get("client_id") || code.redirectUri !== form.get("redirect_uri")
      || code.challenge !== sha256(form.get("code_verifier") ?? ""))
      throw new OAuthError("invalid_grant", "The code is not valid");
    return this.#issue(code.session);
  }

  #renew(form: URLSearchParams): object {
    const old = this.#refresh.get(sha256(form.get("refresh_token") ?? ""));
    if (!old || !isAlive(old.session) || old.session.client.id !== form.get("client_id"))
      throw new OAuthError("invalid_grant", "Sign in again");
    if (old.replacedAt !== undefined && Date.now() - old.replacedAt > reuseGraceMs) {
      old.session.revoked = true; // a used token came back late: somebody may have copied it
      throw new OAuthError("invalid_grant", "Sign in again");
    }
    old.replacedAt ??= Date.now();
    return this.#issue(old.session);
  }

  #issue(session: Session): object {
    const left = session.ends - Date.now();
    const access = randomToken();
    const refresh = randomToken();
    const ttl = Math.min(accessMs, left);
    this.#access.set(sha256(access), session, ttl);
    this.#refresh.set(sha256(refresh), { session }, left);
    return { access_token: access, token_type: "Bearer", expires_in: Math.floor(ttl / 1000), refresh_token: refresh };
  }

  /** The browser that started must be the one that continues, otherwise a link could sign in somebody else's client */
  #own(id: string, browser: string): Pending {
    const pending = this.#pending.get(id);
    if (!pending || !browser || pending.browser !== browser) throw new OAuthError("invalid_request", "The sign-in has expired");
    return pending;
  }

  #checkResource(values: URLSearchParams): void {
    if (values.getAll("resource").some((resource) => resource !== this.resource))
      throw new OAuthError("invalid_target", "Unknown resource");
  }

  #back(request: Request, values: Record<string, string>): string {
    const url = new URL(request.redirectUri);
    const all = { ...values, ...(request.state === undefined ? {} : { state: request.state }), iss: this.#config.url };
    for (const [name, value] of Object.entries(all)) url.searchParams.set(name, value);
    return url.href;
  }
}

const isAlive = (session: Session): boolean => !session.revoked && session.ends > Date.now();

/** Exact match. Programs on the own computer choose their port freely (RFC 8252, 7.3). */
export function allowsRedirect(client: Client, redirectUri: string): boolean {
  if (client.redirectUris.includes(redirectUri)) return true;
  if (!URL.canParse(redirectUri)) return false;
  const url = new URL(redirectUri);
  if (url.protocol !== "http:" || !isLoopback(url) || url.username || url.password || url.hash) return false;
  url.port = "";
  return client.redirectUris.some((entry) => {
    const allowed = new URL(entry);
    allowed.port = "";
    return isLoopback(allowed) && allowed.href === url.href;
  });
}
