import type { IncomingMessage, ServerResponse } from "node:http";

export class TooLarge extends Error {}

export async function readBody(message: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new TooLarge("too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export const readText = async (message: IncomingMessage, max: number): Promise<string> => (await readBody(message, max)).toString("utf8");

export const person = (identity: { email: string; subject: string }): string => identity.email || `sub:${identity.subject}`;

export function json(response: ServerResponse, status: number, body: object): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
