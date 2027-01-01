import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isLoopback, type Client, type Config } from "./config.ts";
import { type Identity, type IdentityProvider, SignInExpired } from "./oidc.ts";
import type { People } from "./people.ts";
import { ExpiringMap, randomToken, sha256 } from "./store.ts";

/** Answer of the token endpoint, or an error that the client understands */
export class OAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const uiClient: Client = { id: "", name: "Edge", redirectUris: [] };

type Request = { client: Client; redirectUri: string; challenge: string; state?: string };
type Pending = Partial<Request> & { browser: string; nonce: string; verifier: string; confirmed: boolean };
type Code = Request & { session: Session; used?: boolean };
export type Session = {
  id: string;
  client: Client;
  identity: Identity;
  ends: number;
  revoked: boolean;
  /** Keys of the valid tokens, the oldest first */
  access: string[];
  refresh: string[];
  refreshing?: Promise<Identity>;
};
type RefreshToken = { session: Session; replacedAt?: number };

const pendingMs = 10 * 60_000;
const codeMs = 60_000;
const uiMs = 8 * 60 * 60_000;
const accessMs = 60 * 60_000;
// Several windows of a client can refresh at the same moment
const reuseGraceMs = 30_000;
const maxTokens = 10; // per session and kind
const maxSessions = 20; // per person
const maxState = 2_000;

/** Authorization server towards MCP clients. All state is in memory, a restart asks everyone to sign in again. */
export class AuthorizationServer {
  readonly #config: Config;
  readonly #provider: IdentityProvider;
  readonly #people: People;
  readonly #pending = new ExpiringMap<Pending>(20_000);
  readonly #codes = new ExpiringMap<Code>(1_000);
  readonly #access = new ExpiringMap<Session>(20_000);
  readonly #ui = new ExpiringMap<Session>(1_000);
  readonly #refresh = new ExpiringMap<RefreshToken>(20_000);
  readonly #sessions = new Map<string, Session[]>();
  readonly #key = randomBytes(32);

  constructor(config: Config, provider: IdentityProvider, people: People) {
    this.#people = people;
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
    if ((state?.length ?? 0) > maxState) throw new OAuthError("invalid_request", "The state is too long");
    this.#wait(id, {
      client, redirectUri, challenge, browser, nonce: randomToken(), verifier: randomToken(), confirmed: false,
      ...(state === null ? {} : { state }),
    });
    return { id, client, redirectHost: new URL(redirectUri).host };
  }

  /** Sign-in at the web interface of the edge. There is no other program to ask about, so it goes straight on. */
  async startUi(browser: string): Promise<string> {
    const id = randomToken();
    const pending: Pending = { browser, nonce: randomToken(), verifier: randomToken(), confirmed: true };
    this.#wait(id, pending);
    return this.#provider.authorizationUrl({ state: id, nonce: pending.nonce, verifier: pending.verifier });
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
    return back(pending, this.#config.url, { error: "access_denied" });
  }

  /** Step 3: the provider sends the browser back */
  async finish(query: URLSearchParams, browser: string): Promise<{ location: string; session?: Session; uiToken?: string; refused?: Identity }> {
    const id = query.get("state") ?? "";
    const pending = this.#own(id, browser);
    if (!pending.confirmed) throw new OAuthError("invalid_request", "The sign-in was not confirmed");
    this.#pending.delete(id);
    const providerCode = query.get("code");
    const refused = { location: back(pending, this.#config.url, { error: "access_denied" }) };
    if (!providerCode) return refused;
    const identity = await this.#provider.signIn(providerCode, pending.verifier, pending.nonce);
    const { people, admins, url, sessionHours } = this.#config;
    if (!isClientRequest(pending)) {
      if (!this.#people.isOn(admins, identity)) return { ...refused, refused: identity };
      this.#people.remember(identity);
      const session: Session = { id: randomToken(), client: uiClient, identity, ends: Date.now() + uiMs, revoked: false, access: [], refresh: [] };
      const uiToken = randomToken();
      this.#ui.set(sha256(uiToken), session, uiMs);
      return { location: `${url}/ui/`, session, uiToken };
    }
    if (people.length && !this.#people.isOn(people, identity)) return { ...refused, refused: identity };
    this.#people.remember(identity);
    const session: Session = { id: randomToken(), client: pending.client, identity, ends: Date.now() + sessionHours * 3_600_000, revoked: false, access: [], refresh: [] };
    this.#keep(session);
    const code = randomToken();
    this.#codes.set(sha256(code), { ...pending, session }, codeMs);
    return { location: back(pending, url, { code }), session };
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

  /** Kept apart from the tokens of the clients, neither works in place of the other */
  uiSession(token: string): Session | undefined {
    const session = this.#ui.get(sha256(token));
    return session && isAlive(session) ? session : undefined;
  }

  endUi(token: string): void {
    this.#ui.delete(sha256(token));
  }

  /** ID token for SAP, renewed shortly before it expires */
  async idToken(session: Session): Promise<string> {
    if (session.identity.expires - Date.now() > 120_000) return session.identity.idToken;
    session.refreshing ??= this.#provider.refresh(session.identity).finally(() => delete session.refreshing);
    try {
      session.identity = await session.refreshing;
    } catch (error) {
      if (error instanceof SignInExpired) this.#end(session);
      throw error;
    }
    return session.identity.idToken;
  }

  #redeem(form: URLSearchParams): object {
    const code = this.#codes.get(sha256(form.get("code") ?? ""));
    if (code?.used) this.#end(code.session); // somebody may have copied it
    const first = code !== undefined && !code.used;
    if (code) code.used = true;
    if (!first || code.client.id !== form.get("client_id") || code.redirectUri !== form.get("redirect_uri")
      || code.challenge !== sha256(form.get("code_verifier") ?? ""))
      throw new OAuthError("invalid_grant", "The code is not valid");
    return this.#issue(code.session);
  }

  #renew(form: URLSearchParams): object {
    const token = form.get("refresh_token") ?? "";
    const old = this.#refresh.get(sha256(token));
    if (!old) {
      // Too old to be kept, but issued here: as below, somebody may have copied it
      const session = this.#issuedFor(token);
      if (session?.client.id === form.get("client_id")) this.#end(session!);
    }
    if (!old || !isAlive(old.session) || old.session.client.id !== form.get("client_id"))
      throw new OAuthError("invalid_grant", "Sign in again");
    if (old.replacedAt !== undefined && Date.now() - old.replacedAt > reuseGraceMs) {
      this.#end(old.session); // a used token came back late: somebody may have copied it
      throw new OAuthError("invalid_grant", "Sign in again");
    }
    old.replacedAt ??= Date.now();
    return this.#issue(old.session);
  }

  #issue(session: Session): object {
    const left = session.ends - Date.now();
    const access = randomToken();
    const value = `${session.id}.${randomToken()}`;
    const refresh = `${value}.${this.#sign(value)}`;
    const ttl = Math.min(accessMs, left);
    this.#access.set(sha256(access), session, ttl);
    this.#refresh.set(sha256(refresh), { session }, left);
    session.access.push(sha256(access));
    session.refresh.push(sha256(refresh));
    // One session must not take the room of the others
    for (const old of session.access.splice(0, session.access.length - maxTokens)) this.#access.delete(old);
    for (const old of session.refresh.splice(0, session.refresh.length - maxTokens)) this.#refresh.delete(old);
    return { access_token: access, token_type: "Bearer", expires_in: Math.floor(ttl / 1000), refresh_token: refresh };
  }

  #sign(value: string): string {
    return createHmac("sha256", this.#key).update(value).digest("base64url");
  }

  /** The session of a renewal token that is no longer kept. The signature keeps others from ending sessions. */
  #issuedFor(token: string): Session | undefined {
    const [id = "", random = "", signature = ""] = token.split(".");
    const expected = Buffer.from(this.#sign(`${id}.${random}`));
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    for (const sessions of this.#sessions.values()) for (const session of sessions) if (session.id === id) return session;
    return undefined;
  }

  #wait(id: string, pending: Pending): void {
    if (this.#pending.isFull) throw new OAuthError("temporarily_unavailable", "Too many sign-ins at the moment");
    this.#pending.set(id, pending, pendingMs);
  }

  #keep(session: Session): void {
    const { subject } = session.identity;
    for (const [person, sessions] of this.#sessions) if (!sessions.some(isAlive)) this.#sessions.delete(person);
    const own = [...(this.#sessions.get(subject) ?? []).filter(isAlive), session];
    for (const old of own.splice(0, own.length - maxSessions)) this.#end(old);
    this.#sessions.set(subject, own);
  }

  #end(session: Session): void {
    session.revoked = true;
    for (const key of session.access.splice(0)) this.#access.delete(key);
    for (const key of session.refresh.splice(0)) this.#refresh.delete(key);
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
}

const isClientRequest = (pending: Pending): pending is Pending & Request => pending.client !== undefined;

/** Back to the program that asked, or to the web interface */
function back(request: Partial<Request>, issuer: string, values: Record<string, string>): string {
  if (request.redirectUri === undefined) return `${issuer}/ui/refused`;
  const url = new URL(request.redirectUri);
  const all = { ...values, ...(request.state === undefined ? {} : { state: request.state }), iss: issuer };
  for (const [name, value] of Object.entries(all)) url.searchParams.set(name, value);
  return url.href;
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
