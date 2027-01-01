# Sign in with Microsoft Entra ID

People sign in at the edge with their work account instead of a Google account. SAP checks the same ID token once more and logs on the mapped user.

**Status, January 2027: not tested with a real tenant.** The guide follows the documentation of Microsoft. The edge was tested against a simulated provider and has read the public metadata of Entra ID. Please report what is different for you.

## What is different from Google

| | |
| --- | --- |
| Issuer | Every tenant has its own. The general addresses with `common` or `organizations` do not work: they would let in accounts of other companies, and the edge refuses them |
| ID of a person | `oid`, the *object ID*. It is the same in every app of the tenant. Entra's `sub` is [different in every app](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference), so a new app registration would break every mapping in SAP |
| E-mail address | Microsoft says [never to use it for authorizations](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference), because it can change and is not guaranteed to be correct. The edge ignores it. Settings and rules name people by object ID |

## 1. Register the edge in Entra ID

You need a role that may register apps and give admin consent. The names can differ slightly in your language.

1. In the [Microsoft Entra admin center](https://entra.microsoft.com) open **App registrations > New registration**. Choose accounts **in this organizational directory only** (single tenant).
2. Redirect URI: platform **Web**, address `<EDGE_URL>/callback`, for example `http://localhost:8080/callback`. Do not choose *Single-page application*. `http` [works only for localhost](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url), everything else needs `https`.
3. From **Overview** note the **Application (client) ID** and the **Directory (tenant) ID**.
4. **Certificates & secrets > New client secret**: copy the **Value**, not the *Secret ID*. It is shown only once. Note when it expires: after that nobody can sign in or renew a sign-in.
5. **API permissions**: add the delegated permissions `openid`, `profile` and `offline_access` of Microsoft Graph, then **Grant admin consent**. The edge needs no others. You can remove `User.Read`.
6. Open the app under **Enterprise applications > Properties**, set [**Assignment required?**](https://learn.microsoft.com/en-us/entra/identity-platform/howto-restrict-your-app-to-a-set-of-users) to **Yes** and save. Then add the people under **Users and groups**. Everybody else is refused by Entra ID. Global administrators are not affected by this.
7. Note the **Object ID** of every person under **Users**. For guests it is the one in your tenant.

Do not add anything under **Expose an API** for this app. Other programs could then get a token for SAP without the edge and its rules.

## 2. Accept it in SAP

Follow steps 2 to 4 in [Sign in with Microsoft Entra ID](https://github.com/abap-ai-bridge/ai-bridge-mcp/blob/main/docs/oauth-entra.md#2-trust-the-certificates) of ai-bridge-mcp, with the client ID from above: certificates in `STRUST`, configuration in `SOIDC` with `oid`, object ID as alias in `SU01`.

`SOIDC` holds only one configuration per issuer and client. A tenant therefore has one client ID for each SAP client.

## 3. Set up the edge

Like in the [README](../README.md#set-up), with these lines in `.env`:

```
OIDC_ISSUER=https://login.microsoftonline.com/<directory (tenant) ID>/v2.0
OIDC_ID_CLAIM=oid
OIDC_CLIENT_ID=<application (client) ID>
OIDC_CLIENT_SECRET=<value of the client secret>
EDGE_ADMINS=sub:<object ID>
```

- Write the tenant ID as the long number with hyphens, not as `example.com`.
- People are always written as `sub:` and their object ID, for example `sub:00000000-0000-0000-0000-00000000000a`: in `EDGE_ADMINS`, `EDGE_PEOPLE` and the rules. An e-mail address there matches nobody. As soon as there is any rule, people without a rule of their own get no tools.
- With an address other than `localhost` you also need `EDGE_PEOPLE`. If step 1.6 is done, `*` is enough, because Entra ID already refuses everybody else.
- The log and the interface show the object ID instead of a name.
- If you change `OIDC_ID_CLAIM` later, the edge knows everybody under a new ID. Change lists and rules at the same time.

Start the edge and sign in as described there.

## If something fails

| Symptom | Cause |
| --- | --- |
| `AADSTS50011` | The redirect address is not registered exactly like this, or upper and lower case differ |
| `AADSTS50105` | The person is not assigned to the app, step 1.6 |
| `AADSTS7000215`, `AADSTS7000222` | Wrong client secret, often the *Secret ID* instead of the value, or it has expired |
| "OIDC_ISSUER does not match the metadata" | `common`, `organizations` or a domain instead of the tenant ID, or `/v2.0` is missing |
| "the ID token has no oid" | The permission `profile` is missing |
| The edge refuses the person | The log shows the ID as `sub:...`. Compare it with `EDGE_PEOPLE` or `EDGE_ADMINS` |
| "SAP did not accept this sign-in" | The alias in `SU01` is not the object ID, or issuer, client ID or claim in `SOIDC` are wrong |
