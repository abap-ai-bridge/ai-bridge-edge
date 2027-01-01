import { createHash } from "node:crypto";
import { isObject } from "./json.ts";
import { randomToken } from "./store.ts";

type Values = Record<string, unknown>;

const key = "confirm"; // the only question, the answer comes back under the same name
const validMs = 10 * 60_000;

/** Can this client show a question to the person? A client that names no mode knows forms. */
export function canAsk(params: Values): boolean {
  const meta = isObject(params._meta) ? params._meta : {};
  const capabilities = meta["io.modelcontextprotocol/protocolVersion"] === "2026-07-28" ? meta["io.modelcontextprotocol/clientCapabilities"] : undefined;
  const elicitation = isObject(capabilities) ? capabilities.elicitation : undefined;
  return isObject(elicitation) && (elicitation.form !== undefined || elicitation.url === undefined);
}

/** What the person answered, if this call repeats an earlier one */
export function actionOf(params: Values): string | undefined {
  const answer = isObject(params.inputResponses) ? params.inputResponses[key] : undefined;
  return isObject(answer) && typeof answer.action === "string" ? answer.action : undefined;
}

/** Questions before a change that nobody has answered yet, only in memory. An answer counts once, for the same call of the same person. */
export class Questions {
  readonly #open = new Map<string, { digest: string; until: number }>();

  /** The result that makes the client ask. The form has no fields, the person only agrees or not. */
  ask(subject: string[], text: string): object {
    const now = Date.now();
    for (const [id, { until }] of this.#open) if (until < now) this.#open.delete(id);
    const id = randomToken();
    this.#open.set(id, { digest: digest([...subject, text]), until: now + validMs });
    return {
      inputRequests: { [key]: { method: "elicitation/create", params: { mode: "form", message: text, requestedSchema: { type: "object", properties: {} } } } },
      requestState: id,
    };
  }

  /** Uses up the question. True if exactly this was asked. */
  take(params: Values, subject: string[], text: string): boolean {
    const id = typeof params.requestState === "string" ? params.requestState : "";
    const question = this.#open.get(id);
    this.#open.delete(id);
    return question !== undefined && question.until >= Date.now() && question.digest === digest([...subject, text]);
  }
}

const digest = (parts: string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
