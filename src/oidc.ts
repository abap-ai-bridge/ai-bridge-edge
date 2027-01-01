import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Config } from "./config.ts";
import { sha256 } from "./store.ts";

export type Identity = { subject: string; email: string; idToken: string; expires: number; refreshToken?: string };

type Metadata = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };

/** The provider does not accept the person any more, a new sign-in is needed */
export class SignInExpired extends Error {}

/** Signs people in at Google or another OpenID Connect provider. Only the ID token is used, SAP checks it once more. */
export class IdentityProvider {
  readonly #config: Config;
  #metadata: Promise<Metadata> | undefined;
  #keys: ReturnType<typeof createRemoteJWKSet> | undefined;

  constructor(config: Config) {
    this.#config = config;
  }

  get redirectUri(): string {
    return `${this.#config.url}/callback`;
  }

  async authorizationUrl(values: { state: string; nonce: string; verifier: string }): Promise<string> {
    const url = new URL((await this.#discover()).authorization_endpoint);
    const google = this.#config.issuer === "https://accounts.google.com";
    const parameters = {
      response_type: "code",
      client_id: this.#config.clientId,
      redirect_uri: this.redirectUri,
      // Entra ID sends the object ID only with "profile", and an address there is not confirmed
      scope: google ? "openid email" : this.#config.idClaim === "oid" ? "openid profile offline_access" : "openid email offline_access",
      state: values.state,
      nonce: values.nonce,
      code_challenge: sha256(values.verifier),
      code_challenge_method: "S256",
      // Google sends a refresh token only with these two
      ...(google ? { access_type: "offline", prompt: "consent select_account" } : {}),
    };
    for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
    return url.href;
  }

  async signIn(code: string, verifier: string, nonce: string): Promise<Identity> {
    return this.#tokens({ grant_type: "authorization_code", code, redirect_uri: this.redirectUri, code_verifier: verifier }, nonce);
  }

  async refresh(identity: Identity): Promise<Identity> {
    if (!identity.refreshToken) throw new SignInExpired("no refresh token");
    const fresh = await this.#tokens({ grant_type: "refresh_token", refresh_token: identity.refreshToken });
    if (fresh.subject !== identity.subject) throw new SignInExpired("another person came back");
    if (fresh.email && fresh.email !== identity.email) throw new SignInExpired("the address has changed"); // everything that depends on it is checked at the sign-in
    // Some providers leave the address out here. The account is the same, so the address of the sign-in stays.
    return { ...fresh, email: fresh.email || identity.email, refreshToken: fresh.refreshToken ?? identity.refreshToken };
  }

  async #tokens(parameters: Record<string, string>, nonce?: string): Promise<Identity> {
    const { token_endpoint } = await this.#discover();
    const response = await fetch(token_endpoint, {
      method: "POST",
      body: new URLSearchParams({ ...parameters, client_id: this.#config.clientId, client_secret: this.#config.clientSecret }),
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (body.error === "invalid_grant") throw new SignInExpired("invalid_grant");
    if (!response.ok) throw new Error(`token endpoint: HTTP ${response.status} ${String(body.error ?? "")}`);
    if (typeof body.id_token !== "string") throw new SignInExpired("no ID token in the answer");
    const identity = await this.#verify(body.id_token, nonce);
    return typeof body.refresh_token === "string" ? { ...identity, refreshToken: body.refresh_token } : identity;
  }

  async #verify(idToken: string, nonce?: string): Promise<Identity> {
    const { issuer, jwks_uri } = await this.#discover();
    this.#keys ??= createRemoteJWKSet(new URL(jwks_uri));
    const { payload } = await jwtVerify(idToken, this.#keys, {
      issuer,
      audience: this.#config.clientId,
      requiredClaims: ["sub", "exp", "iat"],
      clockTolerance: 30,
    });
    if (nonce !== undefined && payload.nonce !== nonce) throw new Error("ID token has another nonce");
    const email = payload.email_verified === true && typeof payload.email === "string" && payload.email.includes("@") ? payload.email.toLowerCase() : "";
    const subject = payload[this.#config.idClaim];
    if (typeof subject !== "string" || !subject) throw new Error(`the ID token has no ${this.#config.idClaim}`);
    return { subject, email, idToken, expires: payload.exp! * 1000 };
  }

  #discover(): Promise<Metadata> {
    this.#metadata ??= this.#load().catch((error: unknown) => {
      this.#metadata = undefined; // try again with the next request
      throw error;
    });
    return this.#metadata;
  }

  async #load(): Promise<Metadata> {
    const address = `${this.#config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
    const response = await fetch(address, { redirect: "error", signal: AbortSignal.timeout(8_000) });
    const metadata = (await response.json()) as Metadata;
    if (metadata.issuer !== this.#config.issuer) throw new Error("OIDC_ISSUER does not match the metadata of the provider");
    return metadata;
  }
}
