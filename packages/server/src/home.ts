import { existsSync } from "node:fs";
import { join } from "node:path";
import { INCOMING, MOVED, serverOf } from "@tjorch/runner";

/** Held by the server that runs on a data directory. */
export const SERVER_LOCK = "server.lock";
export const PUSH_KEY = "push-key";

/** Why no server can be started on a data directory, or null if one can. */
export function whyNoServer(dataDir: string): string | null {
  if (existsSync(join(dataDir, INCOMING))) return `a server was being moved into ${dataDir} when that was cut off; \`tjorch server import\` with the same file finishes it`;
  const elsewhere = serverOf(dataDir);
  if (elsewhere) return `the agents of this machine work for ${elsewhere}, and ${dataDir} belongs to that. \`tjorch server export\` over there and \`tjorch server import\` here move that server to this machine; another one beside it needs a directory of its own, named by TJORCH_HOME`;
  if (existsSync(join(dataDir, MOVED))) return `the server of ${dataDir} has moved to another machine. \`tjorch runner pair\` lets the agents here work for it, and \`tjorch server export --undo\` takes it back`;
  return null;
}
