import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";

/** A failed API call, with the server's explanation. */
export class ApiError extends Error {}

/** Where the server is: `$TJORCH_URL` (set for agents), else what the running server wrote down. */
export function serverUrl(): string {
  if (process.env.TJORCH_URL) return process.env.TJORCH_URL;
  const file = join(dataDir(), "url");
  if (!existsSync(file)) throw new ApiError("tjorch is not running. Start it with: tjorch serve");
  return readFileSync(file, "utf8").trim();
}

function operatorToken(): string {
  const file = join(dataDir(), "operator-token");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

export async function api<T = any>(method: "GET" | "POST", path: string, body?: unknown, raw = false): Promise<T> {
  let res: Response;
  try {
    res = await fetch(serverUrl() + path, {
      method,
      // An agent's CLI never sends the operator token: inside a turn only the turn token counts.
      headers: { authorization: `Bearer ${process.env.TJORCH_TURN ? "" : operatorToken()}`, "content-type": "application/json", "x-tjorch-actor": process.env.USER ?? "local" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(`cannot reach tjorch at ${serverUrl()}. Is \`tjorch serve\` running?`);
  }
  if (raw && res.ok) return (await res.text()) as T;
  const data = (await res.json()) as any;
  if (!res.ok) throw new ApiError(data.error ?? `request failed (${res.status})`);
  return data as T;
}
