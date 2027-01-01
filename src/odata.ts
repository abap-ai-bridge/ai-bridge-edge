import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { errorBody, type Answer, type Tool } from "./bridge.ts";
import type { ServiceConfig } from "./config.ts";
import { readMetadata, type Entity, type Metadata, type Property } from "./edmx.ts";
import { readJson, writeJson } from "./files.ts";
import { readText } from "./http.ts";
import { isObject, parseExact } from "./json.ts";
import { actionOf, canAsk, Questions } from "./questions.ts";
import type { SapSystem } from "./sap.ts";

export type Switch = { read: boolean; write: boolean };
type Operation = "read" | "create" | "update" | "delete";
type Service = { system: SapSystem; config: ServiceConfig; id: string; prefix: string };
type Target = { service: Service; entity: string; operation: Operation };
type Reply = { status: number; headers: IncomingHttpHeaders; text: string };
type Values = Record<string, unknown>;
/** A checked change: the resource at the service and the content for SAP */
type Change = { resource: string; body: string | undefined; etag: string | undefined };

const operations: Operation[] = ["read", "create", "update", "delete"];
const metadataMs = 10 * 60_000;
const metadataTimeoutMs = 20_000; // SAP can take a while to build them for the first time
const maxAnswer = 5_000_000;
const maxText = 400_000;
const maxRows = 200;
const maxQuestion = 3_500; // clients cut longer texts

/** A wish that cannot be fulfilled, the model reads the text and can correct itself */
class Refused extends Error {}

/**
 * Tools on OData services, for systems and data without tools of the ABAP AI Bridge. Every entity is off until
 * somebody switches it on, reading and writing apart. SAP runs every call as the signed-in person.
 */
export class ODataServices {
  readonly #services: Service[];
  readonly #file: string;
  readonly #metadata = new Map<string, { loaded: number; value: Promise<Metadata> }>();
  readonly #questions = new Questions();
  #switches: Record<string, Switch> = {};

  constructor(systems: { system: SapSystem; services: ServiceConfig[] }[], dataDir: string) {
    this.#services = systems.flatMap(({ system, services }) => services.map((config) => ({
      system, config, id: `${system.alias}/${config.name}`, prefix: `${system.alias ? `${system.alias}_` : ""}${config.name}_`,
    })));
    this.#file = join(dataDir, "odata.json");
    const content = readJson(this.#file) ?? {};
    if (!isObject(content)) throw new Error(`${this.#file} is damaged`);
    for (const [key, value] of Object.entries(content)) {
      if (!isObject(value) || typeof value.read !== "boolean" || typeof value.write !== "boolean") throw new Error(`${this.#file} is damaged`);
      this.#switches[key] = { read: value.read, write: value.write };
    }
  }

  get isUsed(): boolean {
    return Object.keys(this.#switches).length > 0;
  }

  /** The system has another alias now */
  rename(from: string, to: string): void {
    const next = Object.fromEntries(Object.entries(this.#switches).map(([key, state]) => [key.startsWith(`${from}/`) ? `${to}${key.slice(from.length)}` : key, state]));
    writeJson(this.#file, next);
    this.#switches = next;
  }

  get any(): boolean {
    return this.#services.length > 0;
  }

  /** Is this the name of a tool on a service? Then it needs a rule that names it, and never goes to the bridge. */
  owns(tool: string): boolean {
    return this.#find(tool) !== undefined;
  }

  /** Does this tool change data? */
  writes(tool: string): boolean {
    const target = this.#find(tool);
    return target !== undefined && target.operation !== "read";
  }

  /** The tools that are switched on and allowed. A service that does not answer takes only its own tools away. */
  async list(idToken: string, allowed: (tool: string) => boolean): Promise<{ tools: Tool[]; problems: string[] }> {
    const problems: string[] = [];
    const lists = await Promise.all(this.#services.map(async (service): Promise<Tool[]> => {
      const names = Object.entries(this.#switches).filter(([key, { read, write }]) => key.startsWith(`${service.id}/`) && (read || write)).map(([key]) => key.slice(service.id.length + 1));
      const wanted = names.filter((name) => operations.some((operation) => allowed(`${service.prefix}${name}_${operation}`)));
      if (!wanted.length) return [];
      try {
        const { entities, version } = await this.#load(service, idToken);
        return entities.filter(({ name }) => wanted.includes(name)).flatMap((entity) =>
          operations.filter((operation) => this.#isOn(service, entity, operation)).map((operation) => describe(service, entity, operation, version))).filter(({ name }) => allowed(name));
      } catch (error) {
        problems.push(`${service.id}: ${(error as Error).message}`);
        return [];
      }
    }));
    return { tools: lists.flat(), problems };
  }

  /**
   * @param person the account, an answer only counts for the one who was asked
   * @param beforeChange runs right before SAP gets a change, false stops it
   */
  async call(message: Values, tool: string, idToken: string, person: string, beforeChange: () => boolean): Promise<Answer> {
    const { service, entity: name, operation } = this.#find(tool)!;
    // A call without an ID gets no answer, so nobody would learn whether a change was saved
    if (message.id === undefined) return { status: 202, outcome: "refused", reason: "call without an ID" };
    const params = message.params as Values;
    const modern = isObject(params._meta) && params._meta["io.modelcontextprotocol/protocolVersion"] !== undefined;
    const answer = (result: object, outcome: Answer["outcome"], reason?: string): Answer => ({
      status: 200, outcome, ...(reason === undefined ? {} : { reason }),
      body: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ...(modern ? { resultType: "complete" } : {}), ...result } }),
    });
    try {
      const { entities, version } = await this.#load(service, idToken);
      const entity = entities.find((entry) => entry.name === name);
      if (!entity || !this.#isOn(service, entity, operation))
        return { status: 200, outcome: "refused", reason: "not switched on", body: errorBody(message.id, -32602, "Unknown tool") };
      const args = params.arguments ?? {};
      if (!isObject(args)) throw new Refused("arguments must be an object");
      let content: Values;
      if (operation === "read") content = await this.#read(service, entity, version, args, idToken);
      else {
        const change = prepare(entity, version, operation, args);
        const { confirm } = service.config;
        if (confirm === "always" && !canAsk(params)) throw new Refused("Nothing was changed. A person must confirm this tool, and this client cannot ask.");
        if (confirm !== "never" && canAsk(params)) {
          const text = question(service, entity, operation, args);
          const subject = [person, tool, JSON.stringify(args)];
          const action = actionOf(params);
          const isKnown = this.#questions.take(params, subject, text);
          if (action === "decline" || action === "cancel") {
            const shown = action === "decline" ? "Nothing was changed, the person declined. Do not try again unless the person asks for it." : "Nothing was changed, the person did not answer the question.";
            return answer({ content: [{ type: "text", text: shown }], isError: true }, "refused", "the person did not agree");
          }
          // Too late, used already or for another call: ask again
          if (action !== "accept" || !isKnown) return answer({ resultType: "input_required", ...this.#questions.ask(subject, text) }, "question");
        }
        if (!beforeChange()) return { status: 503, outcome: "error", reason: "log not writable", body: errorBody(message.id, -32000, "Nothing was changed: the log of the edge is not writable") };
        content = await this.#write(service, entity, version, operation, change, idToken);
      }
      const text = JSON.stringify(content);
      if (text.length > maxText && operation !== "read") return answer({ content: [{ type: "text", text: '{"done":true}' }], structuredContent: { done: true }, isError: false }, "ok");
      if (text.length > maxText) throw new Refused("The answer is too long. Ask for fewer rows or fewer fields with select.");
      return answer({ content: [{ type: "text", text }], structuredContent: content, isError: false }, "ok");
    } catch (error) {
      const text = (error as Error).message;
      if (!(error instanceof Refused)) console.error(`OData call failed (${service.id}):`, text);
      const shown = error instanceof Refused ? text : operation === "read" ? "The service is not reachable" : "The connection broke off. Check whether the change was saved before you try again.";
      return answer({ content: [{ type: "text", text: shown }], isError: true }, "error", error instanceof Refused ? "refused by SAP or wrong input" : "not reachable");
    }
  }

  /** All entity sets with their switches, for the web interface */
  async overview(idToken: string, fresh: boolean): Promise<{ entities: object[]; problems: string[] }> {
    if (fresh) this.#metadata.clear();
    const problems: string[] = [];
    const lists = await Promise.all(this.#services.map(async (service) => {
      const common = { service: service.id, alias: service.system.alias, serviceName: service.config.name, description: service.config.description };
      const known = Object.entries(this.#switches).filter(([key]) => key.startsWith(`${service.id}/`));
      try {
        const { version, entities } = await this.#load(service, idToken);
        return entities.map((entity) => ({
          ...common, entity: entity.name, version: `V${version}`, writable: entity.creatable || entity.updatable || entity.deletable, ...this.#switch(service, entity.name),
        }));
      } catch (error) {
        problems.push(`${service.id}: ${(error as Error).message}`);
        return known.map(([key, state]) => ({ ...common, entity: key.slice(service.id.length + 1), version: "", writable: true, ...state }));
      }
    }));
    return { entities: lists.flat(), problems };
  }

  knows(serviceId: string, entity: string): boolean {
    return this.#services.some(({ id }) => id === serviceId) && /^\w{1,100}$/.test(entity);
  }

  set(serviceId: string, entity: string, state: Switch): void {
    const next = { ...this.#switches, [`${serviceId}/${entity}`]: state };
    if (!state.read && !state.write) delete next[`${serviceId}/${entity}`];
    writeJson(this.#file, next);
    this.#switches = next;
  }

  #switch(service: Service, entity: string): Switch {
    return this.#switches[`${service.id}/${entity}`] ?? { read: false, write: false };
  }

  #isOn(service: Service, entity: Entity, operation: Operation): boolean {
    const { read, write } = this.#switch(service, entity.name);
    if (operation === "read") return read;
    return write && { create: entity.creatable, update: entity.updatable, delete: entity.deletable }[operation];
  }

  #find(tool: string): Target | undefined {
    const service = this.#services.find(({ prefix }) => tool.startsWith(prefix));
    const end = tool.lastIndexOf("_");
    const operation = operations.find((entry) => entry === tool.slice(end + 1));
    const entity = service ? tool.slice(service.prefix.length, end) : "";
    return service && operation && entity ? { service, entity, operation } : undefined;
  }

  #load(service: Service, idToken: string): Promise<Metadata> {
    const known = this.#metadata.get(service.id);
    if (known && Date.now() - known.loaded < metadataMs) return known.value;
    const value = this.#fetch(service, "$metadata", idToken, { headers: { accept: "application/xml" }, timeoutMs: metadataTimeoutMs }).then(({ status, text }) => {
      if (status !== 200) throw new Refused(status === 401 || status === 403 ? "SAP does not allow this service for the person" : `SAP answered with HTTP ${status}`);
      return readMetadata(text);
    });
    this.#metadata.set(service.id, { loaded: Date.now(), value });
    // The refusal of one person must not count for the next one
    value.catch(() => this.#metadata.get(service.id)?.value === value && this.#metadata.delete(service.id));
    return value;
  }

  async #read(service: Service, entity: Entity, version: 2 | 4, args: Values, idToken: string): Promise<Values> {
    const { key, select, filter, orderby, top = 20, skip = 0, ...rest } = args;
    if (Object.keys(rest).length) throw new Refused(`Unknown argument: ${Object.keys(rest)[0]}`);
    const fields = entity.properties.map(({ name }) => name);
    const query: Record<string, string> = {};
    if (select !== undefined) {
      if (!Array.isArray(select) || !select.length || !select.every((field) => fields.includes(field as string))) throw new Refused(`select must be a list of: ${fields.join(", ")}`);
      query.$select = [...new Set([...entity.keys, ...(select as string[])])].join(",");
    }
    const headers = { accept: version === 4 ? "application/json;IEEE754Compatible=true" : "application/json" };
    if (key !== undefined) {
      if (filter !== undefined || orderby !== undefined) throw new Refused("key does not go together with filter or orderby");
      const reply = await this.#fetch(service, path(entity, version, key), idToken, { headers, query });
      return { row: clean(content(reply, version), entity, reply.headers.etag) };
    }
    const limit = whole(top, "top", 1, maxRows);
    query.$top = String(limit);
    const from = whole(skip, "skip", 0, 1_000_000);
    if (from) query.$skip = String(from);
    if (filter !== undefined) {
      if (typeof filter !== "string" || filter.length > 4_000) throw new Refused("filter must be a text");
      // A path leads to data of other entities, which are perhaps not switched on
      if (filter.replace(/'(?:[^']|'')*'/g, "").match(/[/%]/)) throw new Refused("filter can only use the fields of this entity");
      query.$filter = filter;
    }
    if (orderby !== undefined) {
      const parts = typeof orderby === "string" ? orderby.split(",").map((part) => part.trim()) : [];
      if (!parts.length || !parts.every((part) => fields.includes(part.replace(/ (asc|desc)$/, "")))) throw new Refused("orderby must look like: Field desc, OtherField");
      query.$orderby = parts.join(",");
    }
    const body = content(await this.#fetch(service, encodeURIComponent(entity.name), idToken, { headers, query }), version);
    const rows = version === 4 ? body.value : Array.isArray(body) ? body : body.results;
    if (!Array.isArray(rows)) throw new Refused("SAP sent no rows");
    return { rows: rows.slice(0, limit).map((row) => clean(row as Values, entity)), more: rows.length >= limit };
  }

  async #write(service: Service, entity: Entity, version: 2 | 4, operation: Operation, { resource, body, etag }: Change, idToken: string): Promise<Values> {
    // SAP accepts a change only with a token that belongs to the same session
    const start = await this.#fetch(service, "", idToken, { headers: { accept: "application/json", "x-csrf-token": "Fetch" } });
    if (start.status >= 400) content(start, version);
    const cookie = (start.headers["set-cookie"] ?? []).map((entry) => entry.split(";")[0]).join("; ");
    const reply = await this.#fetch(service, resource, idToken, {
      method: { create: "POST", update: "PATCH", delete: "DELETE", read: "GET" }[operation], body,
      headers: {
        accept: version === 4 ? "application/json;IEEE754Compatible=true" : "application/json",
        ...(body === undefined ? {} : { "content-type": version === 4 ? "application/json;IEEE754Compatible=true" : "application/json" }),
        ...(typeof start.headers["x-csrf-token"] === "string" ? { "x-csrf-token": start.headers["x-csrf-token"] } : {}),
        ...(cookie ? { cookie } : {}), ...(etag === undefined ? {} : { "if-match": etag }),
      },
    });
    if (reply.status === 428) throw new Refused("Nothing was changed. Read the row first and send its @etag as etag.");
    if (reply.status === 412) throw new Refused("Nothing was changed. Somebody else has changed the row, read it again.");
    const saved = reply.status >= 200 && reply.status < 300;
    if (!saved) content(reply, version);
    if (!saved || operation !== "create") return { done: saved };
    try {
      return { done: true, row: clean(content(reply, version), entity, reply.headers.etag) };
    } catch {
      return { done: true }; // saved, only the answer is not readable
    }
  }

  async #fetch(service: Service, resource: string, idToken: string, options: { method?: string; headers: Record<string, string>; query?: Record<string, string>; body?: string | undefined; timeoutMs?: number }): Promise<Reply> {
    const url = new URL(service.config.url);
    url.pathname = `${url.pathname.replace(/\/$/, "")}/${resource}`;
    // OData wants %20, not the plus sign that searchParams writes
    const query = Object.entries(options.query ?? {}).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&");
    if (query) url.search = url.search ? `${url.search}&${query}` : `?${query}`;
    const response = await service.system.request(url, { method: options.method ?? "GET", headers: { ...options.headers, authorization: `Bearer ${idToken}` }, body: options.body, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
    return { status: response.statusCode ?? 502, headers: response.headers, text: await readText(response, maxAnswer) };
  }
}

/** Checks the input before anybody is asked or SAP gets a change */
function prepare(entity: Entity, version: 2 | 4, operation: Operation, args: Values): Change {
  const { key, data, etag, ...rest } = args;
  if (Object.keys(rest).length) throw new Refused(`Unknown argument: ${Object.keys(rest)[0]}`);
  if (operation === "create" && (key !== undefined || etag !== undefined)) throw new Refused("create needs only data, the key is part of it");
  if (operation === "delete" && data !== undefined) throw new Refused("delete needs only key and etag");
  const resource = operation === "create" ? encodeURIComponent(entity.name) : path(entity, version, key);
  const body = operation === "delete" ? undefined : JSON.stringify(toSap(entity, version, data, operation));
  if (etag !== undefined && (typeof etag !== "string" || !/^(W\/)?"[^"\r\n]*"$/.test(etag))) throw new Refused("etag must be the @etag of a row that you have read");
  return { resource, body, etag };
}

/** One plain paragraph, clients show no line breaks */
function question({ system, config }: Service, entity: Entity, operation: Operation, { key, data }: Values): string {
  const list = (values: unknown): string => Object.entries(isObject(values) ? values : {}).map(([name, value]) => {
    const label = entity.properties.find((property) => property.name === name)?.label;
    return `${label && label !== name ? `${label} (${name})` : name} = ${JSON.stringify(value)}`;
  }).join(", ");
  const verb = { read: "Read", create: "Create one row in", update: "Change one row in", delete: "Delete one row from" }[operation];
  const text = [`${verb} ${entity.name}${config.description ? ` (${config.description})` : ""}${system.alias ? ` in ${system.label}` : ""}?`,
    ...(key === undefined ? [] : [`Key: ${list(key)}.`]), ...(data === undefined ? [] : [`${operation === "update" ? "New values" : "Values"}: ${list(data)}.`])].join(" ");
  // Nobody can agree to something that is cut off
  if (text.length > maxQuestion) throw new Refused("Nothing was changed. The input is too long for a question to the person, split the change.");
  return text;
}

function describe({ prefix, system, config }: Service, entity: Entity, operation: Operation, version: 2 | 4): Tool {
  const fields = (properties: Property[]): Record<string, object> => Object.fromEntries(properties.map((property) => [property.name, schema(property)]));
  const key = { type: "object", properties: fields(entity.properties.filter(({ name }) => entity.keys.includes(name))), required: entity.keys, additionalProperties: false };
  const names = entity.properties.map(({ name }) => name);
  const etag = { type: "string", description: "The @etag of the row as you have read it. Protects changes of others" };
  const data = entity.properties.filter(({ name }) => operation === "create" || !entity.keys.includes(name));
  const inputs: Record<Operation, [Record<string, object>, string[]]> = {
    read: [{
      key: { ...key, description: "Reads exactly one row" },
      filter: { type: "string", description: `OData ${version === 4 ? "V4" : "V2"} filter${example(entity.properties, version)}` },
      select: { type: "array", items: { type: "string", enum: names }, description: "Fields to return, initially all" },
      orderby: { type: "string", description: "For example: Field desc" },
      top: { type: "integer", minimum: 1, maximum: maxRows, default: 20 }, skip: { type: "integer", minimum: 0, default: 0 },
    }, []],
    create: [{ data: { type: "object", properties: fields(data), additionalProperties: false } }, ["data"]],
    update: [{ key, data: { type: "object", properties: fields(data), additionalProperties: false, minProperties: 1, description: "Only the fields to change" }, etag }, ["key", "data"]],
    delete: [{ key, etag }, ["key"]],
  };
  const [properties, required] = inputs[operation];
  const verb = { read: "Reads", create: "Creates one row in", update: "Changes one row in", delete: "Deletes one row from" }[operation];
  return {
    name: `${prefix}${entity.name}_${operation}`,
    description: `${system.alias ? `[${system.label}] ` : ""}${verb} ${entity.name}${config.description ? ` (${config.description})` : ""}.${operation === "read" ? ` Fields: ${entity.properties.map(({ name, label }) => (label && label !== name ? `${name} (${label})` : name)).join(", ")}` : ""}`,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint: operation === "read", ...(operation === "read" ? {} : { destructiveHint: operation !== "create" }) },
  };
}

const integers = ["Byte", "SByte", "Int16", "Int32"];
const decimals = ["Decimal", "Int64", "Double", "Single"]; // as text, so that no digit gets lost

function schema({ type, maxLength, label }: Property): object {
  const title = label ? { description: label } : {};
  if (type === "Boolean") return { type: "boolean", ...title };
  if (integers.includes(type)) return { type: "integer", ...title };
  if (decimals.includes(type)) return { type: "string", pattern: "^-?\\d+(\\.\\d+)?$", ...title };
  const format = { Date: "2027-01-31", DateTime: "2027-01-31T00:00:00", DateTimeOffset: "2027-01-31T12:00:00Z", TimeOfDay: "12:30:00", Time: "PT12H30M00S" }[type];
  return { type: "string", ...(maxLength ? { maxLength } : {}), ...title, ...(format ? { examples: [format] } : {}) };
}

/** For the description, a type that has no literal gives none */
function example(properties: Property[], version: 2 | 4): string {
  const property = properties.find(({ type }) => type === "String") ?? properties.find(({ type }) => patterns[type] !== undefined || integers.includes(type) || decimals.includes(type));
  return property ? `, for example: ${property.name} eq ${literal(property, version, sample(property))}` : "";
}

const sample = ({ type }: Property): unknown => type === "Boolean" ? true : integers.includes(type) ? 1 : decimals.includes(type) ? "1" : type === "Guid" ? "00000000-0000-0000-0000-000000000000"
  : type === "Date" ? "2027-01-31" : type === "DateTime" ? "2027-01-31T00:00:00" : type === "DateTimeOffset" ? "2027-01-31T12:00:00Z" : type === "TimeOfDay" ? "12:30:00" : type === "Time" ? "PT12H30M00S" : "X";

const patterns: Record<string, RegExp> = {
  Guid: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, Date: /^\d{4}-\d\d-\d\d$/, DateTime: /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?$/,
  DateTimeOffset: /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/, TimeOfDay: /^\d\d:\d\d(:\d\d(\.\d+)?)?$/, Time: /^PT(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/,
};

/** Checks a value against the type of its field. Numbers arrive as raw JSON, see parseExact. */
function check({ name, type, maxLength }: Property, value: unknown): string | boolean {
  const wrong = (expected: string): never => {
    throw new Refused(`${name} must be ${expected}`);
  };
  if (type === "Boolean") return typeof value === "boolean" ? value : wrong("true or false");
  const text = typeof value === "string" ? value : typeof value === "boolean" || value === null || Array.isArray(value) ? "" : JSON.stringify(value) ?? "";
  if (integers.includes(type)) return /^-?\d{1,10}$/.test(text) ? text : wrong("a whole number");
  if (decimals.includes(type)) return /^-?\d+(\.\d+)?$/.test(text) ? text : wrong("a number");
  if (typeof value !== "string") return wrong("a text");
  if (maxLength && value.length > maxLength) return wrong(`at most ${maxLength} characters long`);
  const pattern = patterns[type];
  return !pattern || pattern.test(value) ? value : wrong(`a ${type}, for example ${String(sample({ name, type, nullable: false }))}`);
}

/** A value as part of an address or filter */
function literal(property: Property, version: 2 | 4, value: unknown): string {
  const checked = String(check(property, value));
  const quoted = `'${checked.replaceAll("'", "''")}'`;
  if (property.type === "String") return quoted;
  // Without quotes only values of a known form, anything else could change the address
  const isSafe = property.type === "Boolean" || integers.includes(property.type) || decimals.includes(property.type) || patterns[property.type] !== undefined;
  if (!isSafe) throw new Refused(`${property.name} cannot be used as a key, the type ${property.type} is not supported`);
  if (version === 4) return checked;
  const prefix = { Guid: "guid", DateTime: "datetime", DateTimeOffset: "datetimeoffset", Time: "time" }[property.type];
  if (prefix) return prefix + quoted;
  return checked + ({ Decimal: "M", Int64: "L", Double: "d", Single: "f" }[property.type] ?? "");
}

function path(entity: Entity, version: 2 | 4, key: unknown): string {
  if (!isObject(key) || Object.keys(key).length !== entity.keys.length || !entity.keys.every((name) => key[name] !== undefined)) throw new Refused(`key needs exactly: ${entity.keys.join(", ")}`);
  const parts = entity.keys.map((name) => [name, encodeURIComponent(literal(entity.properties.find((property) => property.name === name)!, version, key[name]))] as const);
  return `${encodeURIComponent(entity.name)}(${parts.length === 1 ? parts[0]![1] : parts.map(([name, value]) => `${name}=${value}`).join(",")})`;
}

function toSap(entity: Entity, version: 2 | 4, data: unknown, operation: Operation): Values {
  if (!isObject(data) || !Object.keys(data).length) throw new Refused("data must be an object with at least one field");
  return Object.fromEntries(Object.entries(data).map(([name, value]) => {
    const property = entity.properties.find((entry) => entry.name === name);
    if (!property || (operation === "update" && entity.keys.includes(name))) throw new Refused(`data cannot contain ${name}`);
    if (value === null && property.nullable) return [name, null];
    const checked = check(property, value);
    const isNumber = integers.includes(property.type) || (version === 4 && ["Double", "Single"].includes(property.type));
    return [name, isNumber ? Number(checked) : version === 2 && property.type.startsWith("DateTime") ? ticks(property, String(checked)) : checked];
  }));
}

/** The way V2 writes a point in time in JSON */
function ticks({ name, type }: Property, text: string): string {
  const ms = Date.parse(type === "DateTime" ? `${text}Z` : text);
  if (Number.isNaN(ms)) throw new Refused(`${name} is not a valid date`);
  return `/Date(${ms})/`;
}

const isJson = ({ headers }: Reply): boolean => /\bjson\b/i.test(headers["content-type"] ?? "");

/** The content of a good answer, or the message of SAP */
function content(reply: Reply, version: 2 | 4): Values {
  const { status, text } = reply;
  const body = isJson(reply) ? parseExact(text) : undefined;
  if (status === 401) throw new Refused("SAP did not accept this sign-in. Is the account assigned to an SAP user?");
  if (status >= 400) {
    const error = isObject(body) && isObject(body.error) ? body.error.message : undefined;
    const message = isObject(error) ? error.value : error;
    throw new Refused(typeof message === "string" && message ? `SAP: ${message.slice(0, 1_000)}` : status === 403 ? "The SAP user is not allowed to do this" : `SAP answered with HTTP ${status}`);
  }
  const inner = version === 2 && isObject(body) ? body.d : body;
  if (!isObject(inner) && !Array.isArray(inner)) throw new Refused("SAP sent no OData answer");
  return inner as Values;
}

/** Only the known simple fields, dates of V2 readable, and the etag for a later change */
function clean(row: Values, entity: Entity, header?: string): Values {
  const meta = isObject(row.__metadata) ? row.__metadata : {};
  const etag = row["@odata.etag"] ?? row["@etag"] ?? meta.etag ?? header;
  const values = entity.properties.filter(({ name }) => row[name] !== undefined).map(({ name, type }) => [name, readable(row[name], type)]);
  return { ...Object.fromEntries(values), ...(typeof etag === "string" ? { "@etag": etag } : {}) };
}

function readable(value: unknown, type: string): unknown {
  const ms = typeof value === "string" ? /^\/Date\((-?\d+)([+-]\d+)?\)\/$/.exec(value)?.[1] : undefined;
  if (ms === undefined || Math.abs(Number(ms)) > 8.64e15) return value;
  const text = new Date(Number(ms)).toISOString();
  return type === "DateTime" ? text.slice(0, 19) : text;
}

function whole(value: unknown, name: string, min: number, max: number): number {
  const number = typeof value === "number" ? value : isObject(value) ? Number(JSON.stringify(value)) : NaN;
  if (!Number.isInteger(number) || number < min || number > max) throw new Refused(`${name} must be a whole number from ${min} to ${max}`);
  return number;
}
