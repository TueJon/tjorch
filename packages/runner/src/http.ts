import type { IncomingMessage, ServerResponse } from "node:http";
import type { Attachment, ErrorCode } from "@tjorch/client";
import { CommandError } from "@tjorch/core";

export const STATUS: Record<ErrorCode, number> = { invalid_input: 400, unauthorized: 401, forbidden: 403, not_found: 404, invalid_state: 409, conflict: 409, cursor_ahead: 409, unfinished_children: 409, away: 409, storage_full: 507, busy: 503, unreachable: 503 };

/** Pictures a browser can show without running anything in them. Everything else is a download. */
const INLINE = /^image\/(png|jpeg|gif|webp)$/;

export const fileHeaders = ({ name, mediaType, size }: Pick<Attachment, "name" | "mediaType" | "size">) => ({
  "content-type": INLINE.test(mediaType) ? mediaType : "application/octet-stream",
  "content-disposition": `${INLINE.test(mediaType) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
  "content-length": size,
  "content-security-policy": "sandbox",
  "x-content-type-options": "nosniff",
});

export const mediaTypeOf = (req: IncomingMessage): string => (req.headers["content-type"] ?? "").split(";")[0]!.trim();

export function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return void res.destroy(); // a stream had begun; the client connects again
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}

/** Reads on beyond `max`, but keeps nothing of that: a browser sends its next request over the same connection, after the rest. */
export const readBody = (req: IncomingMessage, max = 1_000_000): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) return void chunks.push(chunk);
      chunks = [];
      reject(new CommandError("invalid_input", `the request body is larger than ${max / 1000} kB`));
    });
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });

export function asJson(text: string): object {
  let body: unknown = {};
  try {
    if (text) body = JSON.parse(text);
  } catch {
    throw new CommandError("invalid_input", "the body is not valid JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new CommandError("invalid_input", "the request body must be a JSON object");
  return body;
}
