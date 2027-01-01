# ABAP AI Bridge: Edge

MCP server in front of SAP, for your own computer or network. People sign in with Google or Microsoft Entra ID, and every call runs in SAP as their own user. Roles, tools and business logic stay in SAP: the edge can only take away, never grant.

**Status:** first version, in development, not for production. Tested against a simulated identity provider and a simulated SAP system, and with the official MCP client in protocol versions 2026-07-28 and 2025-11-25. **Not tested yet:** a real SAP system, real OData services, real Google or Entra ID accounts, Claude Code. All repositories: [overview](https://github.com/abap-ai-bridge/ai-bridge#all-repositories).

| The edge does | The edge does not |
| --- | --- |
| sign-in with OAuth, as MCP clients expect it | hold SAP passwords or a technical user |
| pass calls on with the ID token of the person | grant authorizations |
| limit calls per person | change messages, except for blocked tools, the alias of a system and a [trace ID](#operation) |
| block tools, for everyone or by person | add tools on its own, only for [OData services](#odata-services) that you enter and switch on |
| write its own log | log returned data |
| switch everything off with one file | keep business data |

## How the sign-in works

1. The MCP client opens the browser at the edge. The edge shows which program asks.
2. You sign in at Google or Entra ID. The edge gets an ID token.
3. The client gets a token of the edge, never the one from there.
4. With every call the edge sends the ID token to SAP. SAP checks it in `SOIDC` and logs on the mapped user.

Tokens are only kept in memory. After a restart everyone signs in again.

## Before you start

- A system with transaction `SOIDC`, `SAP_BASIS` 7.56 or higher, and in it the [ABAP AI Bridge](https://github.com/abap-ai-bridge/ai-bridge-s4-install) or OData services.
- The logon with a Google ID token works, see [Sign in with Google](https://github.com/abap-ai-bridge/ai-bridge-mcp/blob/main/docs/oauth-google.md).
- Node.js 24 or Docker, on a computer that reaches SAP and Google.

## Set up

These steps are for Google. For Microsoft Entra ID see [Sign in with Microsoft Entra ID](docs/entra-id.md), it replaces steps 1 and 2.

1. In the [Google Cloud Console](https://console.cloud.google.com/auth/clients) create an OAuth client of type **Web application**. Redirect address: `http://localhost:8080/callback`.
2. In `SOIDC` enter this client ID, with the same settings as in the guide above. The client of the guide has another type and does not work here. `SOIDC` holds only one configuration per issuer and client. If there is already one for Google, you have to change its client ID, and sign-ins with the old one stop working. Ask the others who use the system first.
3. Copy `.env.example` to `.env` and fill it in.
4. Only for a system with a private certificate: export its certificate from the browser as a PEM file (Base64) and enter the file as `SAP_CERT_FILE`. The edge then accepts exactly this certificate, even if it was made for another host name. If the console says `EE certificate key too weak`, see [Weak certificates](#weak-certificates).
5. Start it:

```
npm ci --omit=dev
npm start
```

or with Docker:

```
docker compose up -d --build
```

In Docker the certificate has to be mounted into the container, and `localhost` in `SAP_URL` means the container itself.

6. Connect Claude Code, then type `/mcp` in Claude Code, choose `abap` and sign in:

```
claude mcp add --transport http abap http://localhost:8080/mcp
```

## Several SAP systems

One edge can connect several systems or access points. Clients see one MCP server with the tools of all of them. Write them into a file `systems.json` and enter it as `EDGE_SYSTEMS_FILE`, instead of the `SAP_` settings:

```json
[
  { "alias": "EWM", "description": "Extended Warehouse Management, plant Hamburg", "url": "https://ewm.example.com/sap/bc/http/sap/zaib_mcp/logistics" },
  { "alias": "ERP", "description": "S/4HANA, purchasing and finance", "url": "https://erp.example.com/sap/bc/http/sap/zaib_mcp/logistics", "certFile": "erp.pem" }
]
```

- **Alias:** the system ID or any other name of up to 16 letters, digits and hyphens. It stands in front of every tool name. Two systems can offer the same toolset: `EWM_post_goods_receipt` and `ERP_post_goods_receipt` are different tools.
- **Description:** stands in front of every tool description, so that the model knows which system it is about. Write what the system is for, not only its name.
- Everyone signs in once. Every system needs the same client ID in `SOIDC` and the mapping of the person.
- **Connect only systems that need the same protection.** All of them get the same ID token for an hour, and so do the addresses of OData services. Whoever controls one of them could use it to log on to the others as that person, without the edge and its rules. Run a separate edge with its own client ID for production, and give each group of systems only its own client ID in `SOIDC`.
- Blocks, permissions and OData switches belong to the alias. If you only change the alias of a system they move along, also when it was missing for a while. If an alias stands for another address later, the edge does not start until you have checked them.
- If a system does not answer within 10 seconds, its tools are missing from the list. The others keep working.

Whoever can change this file decides where the sign-in of every person is sent. Protect it like a password. A change needs a restart.

## Skills and tables

[Skills](https://github.com/abap-ai-bridge/ai-bridge-base#skills) and [results as a table](https://github.com/abap-ai-bridge/ai-bridge-base#results-as-a-table-in-the-chat) pass through the edge. Older clients get the skills as prompts.

- With several systems the alias stands in the address, `skill://EWM/check-orders/SKILL.md`. The text stays as it is in SAP, because clients compare it with its digest. It names the tools without the alias; the edge tells the model so.
- A skill belongs to a toolset, which the edge does not know. So it decides by system: whoever has no tool of a system in the rules gets no skills from there. A skill contains instructions and no business data. To withdraw a single one, do it in SAP.
- The log shows which skill or page somebody has read.

## Long calls and approval in SAP

- **Calls [in the background](https://github.com/abap-ai-bridge/ai-bridge-base#long-calls-in-the-background):** the client gets a number, with several systems `EWM_…`, and asks for the result with it. The log has one line `started` for the call and one when the client gets the result. Every question in between counts for the limit of calls per minute, about 12 a minute.
- **[Approval on a page in SAP](https://github.com/abap-ai-bridge/ai-bridge-base#confirmation-before-a-change):** the link leads straight to the SAP system under the address from the settings of the edge, not through the edge. The browser of the person must be able to reach it. The AI client cannot approve anything itself, because it has no sign-in to SAP.

## OData services

For systems or data without tools of the ABAP AI Bridge. The edge turns the entities of an OData service, V2 or V4, into tools. Enter the service in `systems.json`, with the address of the service and not of an entity:

```json
[
  { "alias": "ERP", "description": "S/4HANA, purchasing and finance", "url": "https://erp.example.com/sap/bc/http/sap/zaib_mcp/logistics",
    "odata": [{ "name": "stock", "description": "Own service for stock per plant", "url": "https://erp.example.com/sap/opu/odata/sap/ZSTOCK_SRV?sap-client=100" }] }
]
```

Without `url` the system needs no ABAP AI Bridge. The name of a service has up to 16 letters and digits. Then three things must come together before anybody can use an entity:

1. It is switched on in the web interface, tab **OData**: reading, or reading and writing. Everything is off at first.
2. A rule under **Permissions** names the tool, for example `ERP_stock_Plant_read`. *All tools of* a system does not include OData.
3. SAP allows it. Every call runs as the signed-in person. The service must accept the logon with the ID token, and it must check authorizations itself.

A rule also takes away everything that it does not name. If a person should keep the other tools, put them into the rule too.

| Tool | Does |
| --- | --- |
| `..._read` | one row by key, or up to 200 rows with filter, selected fields and sorting |
| `..._create`, `..._update`, `..._delete` | changes one row, only if writing is on |

- **Question before a change:** the person in front of the client is asked first, if the client can do that. With `"confirm": "always"` at the service, clients that cannot ask cannot change anything, recommended for deleting. `"confirm": "never"` switches the question off. An answer is valid for ten minutes, once and only for the same call. A manipulated client can answer by itself, so this protects against mistakes of the model and not against attacks.
- Only simple fields. No navigation to other entities, also not in a filter, no actions and functions, no files.
- No writing for entities with drafts.
- If the service uses ETags, a change needs the `@etag` of the row that was read. This protects the changes of others.
- A tool of the ABAP AI Bridge is the better choice if there is one: it has a description made for models, mandatory filters and its own log in SAP. OData calls are only in the log of the edge.
- Use your own services. For services delivered by SAP, check first whether the SAP API policy and your contract allow access by AI agents.

## Web interface

People in `EDGE_ADMINS` (Google e-mail addresses or account IDs such as `sub:1234567890`, separated by commas) open `http://localhost:8080/ui/`. It is in English and German, light or dark like your system, and works on a phone. Without `EDGE_ADMINS` there is no interface.

![Tools of two systems, one of them blocked](docs/images/tools.png)

The pictures show simulated systems and invented people.

| Tab | Content |
| --- | --- |
| Tools | The tools that your own SAP user may use. **Block** takes a tool away from everyone who comes through this edge: it disappears from the list, and calls are refused at once |
| Permissions | Rules about who may use which tools, see below |
| OData | The entities of the connected OData services, switched off, for reading, or for reading and writing. Only visible if there is such a service |
| Access points | The connected systems and access points with their settings |
| Log | The log of the edge, up to 31 days |

### Permissions

A rule has a name, people and the tools that they may use. Rules only take away:

- People **without a rule** may use everything that SAP allows them, except [OData services](#odata-services): these always need a rule.
- People **with a rule** may only use the tools in it, and only if SAP allows them too. Several rules of a person add up.
- A rule without tools allows nothing. New tools in SAP are not in a rule automatically, except with *All tools of* a system.
- A blocked tool stays blocked, whatever a rule says.
- Rules name e-mail addresses that the provider has confirmed. If it confirms none, such as [Entra ID](docs/entra-id.md), the person gets no tools as soon as there is any rule. Then write the ID of the account into the rule as the log shows it, for example `sub:1234567890`.
- If the address of an account changes, the session ends. Rules for the old address still restrict the person, OData needs a rule for the new one.
- The interface marks addresses that have never signed in, a typing error would otherwise restrict nobody.

![A rule with two people and their tools](docs/images/rule.png)

Changes apply at once. Every change is in the log with the complete rule. You choose from the tools that your own SAP user may use, so the person who maintains rules needs a broad role in SAP.

Blocks and rules are in `data/blocked-tools.json` and `data/rules.json`, switched-on entities in `data/odata.json`, the addresses of every account in `data/people.json` and the systems in `data/known-systems.json`. Back them up: without them restrictions are lost. They only apply at the edge, not to people who call SAP directly.

## Operation

**Switch off:** create a file named `STOP` in the data folder. It works at once and without a restart: calls, sign-ins and renewals get HTTP 503. Delete the file to switch on again.

```
touch data/STOP                              # Node.js
docker compose exec edge touch /data/STOP    # Docker
```

The edge passes on only the MCP methods it needs for tools. Everything else is refused.

On `http://localhost` browsers send cookies to every port. Other programs with a web page on this computer can receive the one of the interface. Sign out when you are done, or use HTTPS with an own name.

To lock out one person, lock the SAP user or remove the mapping. `EDGE_PEOPLE` limits who can sign in, a change needs a restart.

**Log:** `data/log/edge-<day>.jsonl`, one line per call and sign-in with time, person, client, tool, outcome and duration. `EDGE_LOG=full` adds the arguments, which can contain personal data. The log in SAP is separate and stays the one that counts.

Every call has a `trace`, the same value as `TRACE_ID` in table `ZAIB_AUDIT`. With it you find a call of the edge in SAP and the other way round. If the client sends none, the edge creates one (W3C Trace Context).

Outcome `question` means that nothing has changed yet and the person is asked first, by SAP or by the edge. If they do not agree, the next line has the outcome `refused`.

A change through an OData service leaves two lines, `started` and the result. If the first cannot be written, the edge refuses the change, because this is the only log for it. In the same way nobody gets data through OData or loosens a setting without an entry. Arguments are cut after 10,000 characters, and refused requests of the same kind appear once a minute.

For tools of the ABAP AI Bridge SAP can set the level per toolset or access point, field *Log at the Edge* in the [maintenance app](https://github.com/abap-ai-bridge/ai-bridge-fiori/blob/main/docs/maintenance-app.md#how-much-is-logged). It wins over `EDGE_LOG`: full, short, or none, which leaves only refused, failed and writing calls. The edge gets it with the list of tools and asks again after five minutes at the latest. If it does not know the level, it logs without arguments.

**Settings:** all of them are in [.env.example](.env.example). Also possible:

| Setting | Meaning |
| --- | --- |
| `OIDC_ISSUER` | another OpenID Connect provider: [Microsoft Entra ID](docs/entra-id.md), or for example Keycloak. Not tested |
| `OIDC_ID_CLAIM` | the claim with the ID of the account, initially `sub`. `oid` for Entra ID |
| `OIDC_CLIENT_SECRET_FILE` | reads the client secret from a file |
| `EDGE_CLIENTS_FILE` | more MCP clients, see below |
| `EDGE_TLS_CERT`, `EDGE_TLS_KEY` | HTTPS directly at the edge, PEM files |
| `EDGE_HOST` | address to listen on, initially only `127.0.0.1` |
| `EDGE_DATA` | data folder, initially `data` |
| `SAP_TIMEOUT_SECONDS` | initially 60 |
| `EDGE_BEHIND_PROXY` | `yes` behind exactly one reverse proxy that adds `X-Forwarded-For`. Without the proxy anybody could write this header. If it is missing behind a proxy, all people share one limit |

### Weak certificates

Some test systems have a certificate with a key of only 1024 bits. Node.js refuses it. The better way is a new certificate in `STRUST`. If that is not possible, set `SAP_ALLOW_WEAK_KEY=yes`, or `"allowWeakKey": true` for the system in `systems.json`. It applies only to this system and only together with its certificate, never to the identity provider. Then somebody with great effort could compute the key and read the sign-ins on the way to SAP. They are valid for the other systems of the same edge too, so do not connect such a system next to one that needs more protection. Do not use it for production.

### More MCP clients

Only known clients can start a sign-in, initially Claude Code. The edge does not load descriptions of clients from the internet. Add others in a JSON file:

```json
[{ "id": "https://client.example.com/metadata.json", "name": "Example", "redirectUris": ["https://client.example.com/callback"] }]
```

`id` is the address that the client sends as `client_id`, a *Client ID Metadata Document*. Clients that can only register themselves (*Dynamic Client Registration*) do not work.

### Other computers

Other computers need an address with HTTPS. Google accepts neither an IP address nor an internal name such as `edge.local` as redirect address, only `localhost` or a name below a public domain. The name may point to an internal address. The edge needs no access from the internet for this.

claude.ai and the Claude apps call from the cloud of Anthropic. For them the edge must be [reachable from the internet](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp). Do this only after the tests above, and:

- Fill `EDGE_PEOPLE` with addresses, not with `*`. Otherwise everybody with a Google account can sign in at the edge. SAP refuses strangers, but each of their calls reaches it.
- Put a reverse proxy in front and set `EDGE_BEHIND_PROXY`. The edge allows 120 requests a minute per address without a sign-in, the proxy should also limit the total.
- Do not open `/ui/` to the internet, block the path in the proxy.

## If something fails

| Symptom | Cause |
| --- | --- |
| "SAP did not accept this sign-in" | The account is not mapped to an SAP user, or client ID or keys are missing in `SOIDC` |
| "SAP sent no MCP answer" | `SAP_URL` is wrong, or the service is not active |
| "not reachable" | Network or certificate. The console of the edge shows the reason. `EE certificate key too weak`: see [Weak certificates](#weak-certificates) |
| The browser shows "Unknown client" | See [More MCP clients](#more-mcp-clients) |
| Google shows `redirect_uri_mismatch` | The redirect address at Google is not exactly `<EDGE_URL>/callback` |
| "It is not known whether the call was carried out" | SAP took too long or answered with an error page. Check in SAP before you repeat a change |
| The edge does not start, "another address than before" | See [Several SAP systems](#several-sap-systems) |
| A new sign-in is needed after some days | `EDGE_SESSION_HOURS`, or Google ended the sign-in because the app is still in testing there |

## Development

```
npm ci
npm test   # type check, then tests without SAP and Google
```

Packages at run time: [jose](https://github.com/panva/jose) for checking tokens and [saxes](https://github.com/lddubeau/saxes) for the XML of OData services. The interface is plain HTML, CSS and JavaScript in `ui/`, without a framework, a build step or files from elsewhere. It looks similar to SAP Fiori, but contains no UI5 and nothing else from SAP.

## License

Apache License 2.0
