import type { JWTVerifyGetKey } from "jose";
import { concat } from "./bytes";

export type Deps = { fetch: typeof fetch; jwks: JWTVerifyGetKey; now: () => Date };

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

// Fields a handler adds to the request's single log line.
export type LogFields = Record<string, unknown>;

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// Reads at most `max` bytes, whatever the Content-Length claims; `error` builds what to throw beyond that.
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  error: () => Error,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw error();
    }
    chunks.push(value);
  }
  return concat(chunks);
}

export async function readJson(request: Request, max: number): Promise<unknown> {
  const tooLarge = () => new HttpError(413, `request body exceeds ${max} bytes`);
  if (Number(request.headers.get("content-length") ?? 0) > max) throw tooLarge();
  const bytes = await readCapped(request.body, max, tooLarge);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError(400, "request body is not JSON");
  }
}
