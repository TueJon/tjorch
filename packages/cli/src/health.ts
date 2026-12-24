import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TjorchClient, type HealthResponse } from "@tjorch/client";
import { isHeld, RUNNER_LOCK, serverOf } from "@tjorch/runner";
import { operatorToken, SERVER_LOCK } from "@tjorch/server";

/** Whether the server or the runner of a data directory runs. */
export const isRunning = (dir: string): boolean => isHeld(dir, serverOf(dir) ? RUNNER_LOCK : SERVER_LOCK);

/** The server of a data directory, asked by its operator, if it runs and takes requests. */
export function serverIn(dir: string): { url: string; api: TjorchClient } | null {
  if (serverOf(dir) || !isRunning(dir) || !existsSync(join(dir, "url"))) return null;
  const url = readFileSync(join(dir, "url"), "utf8").trim();
  return { url, api: new TjorchClient({ url, token: operatorToken(dir) }) };
}

/** What a server says of itself to everybody. Throws if nobody answers at the address, or somebody else does. */
export async function healthOf(address: string): Promise<HealthResponse> {
  const answer = await fetch(new URL("/health", address), { signal: AbortSignal.timeout(10_000), redirect: "manual" }).catch((err: Error & { cause?: Error }) => {
    throw new Error(`nobody answers there: ${err.cause?.message || err.message}`);
  });
  const said = (await answer.json().catch(() => null)) as (Partial<HealthResponse> & { code?: string }) | null;
  if (said?.startedAt !== undefined) return said as HealthResponse;
  throw new Error(answer.status === 403 && said?.code === "forbidden" ? "a server of tjorch answers there that does not know this address; it reads `publicUrls` in config.toml at its start" : `what answers there is not tjorch (HTTP ${answer.status})`);
}
