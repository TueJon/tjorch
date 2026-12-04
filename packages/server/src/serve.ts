import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { Dispatcher, Engine, openDb, type AgentConfig } from "@tjorch/core";
import { createApi } from "./api.js";
import { loadPlugins, type PluginHost } from "./plugins.js";

export interface ServeOptions {
  dataDir: string;
  agents: Record<string, AgentConfig>;
  port?: number;
  host?: string;
  maxParallel?: number;
  turnBudget?: number;
  /** Directory with the `tjorch` executable, put on every agent's PATH. */
  binDir?: string;
  tickMs?: number;
  run?: { pollMs?: number; killGraceMs?: number };
  /** Plugin modules: npm package names, or paths relative to the data directory. */
  plugins?: string[];
  /** Per-plugin configuration, keyed by plugin name. */
  plugin?: Record<string, Record<string, unknown>>;
  log?: (message: string) => void;
}

export interface Running {
  url: string;
  engine: Engine;
  operatorToken: string;
  plugins: PluginHost;
  close(): Promise<void>;
}

/** Reads the operator token of a data directory, creating it on first use (file mode 600). */
export function operatorToken(dataDir: string): string {
  const file = join(dataDir, "operator-token");
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, randomBytes(24).toString("base64url") + "\n", { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  return readFileSync(file, "utf8").trim();
}

/** Starts tjorch: database, API and dispatcher in one process. */
export async function serve(options: ServeOptions): Promise<Running> {
  const host = options.host ?? "127.0.0.1";
  mkdirSync(options.dataDir, { recursive: true });
  const db = openDb(join(options.dataDir, "tjorch.db"));
  const engine = new Engine(db, { turnBudget: options.turnBudget });
  const token = operatorToken(options.dataDir);

  const allowedHosts: string[] = [];
  const api: Server = createApi({ engine, dataDir: options.dataDir, operatorToken: token, allowedHosts });
  await new Promise<void>((resolve, reject) => {
    api.once("error", reject);
    api.listen(options.port ?? 4580, host, resolve);
  });
  const address = api.address();
  const port = typeof address === "object" && address ? address.port : options.port!;
  allowedHosts.push(`${host}:${port}`, `localhost:${port}`);
  const url = `http://${host}:${port}`;
  writeFileSync(join(options.dataDir, "url"), url + "\n");

  const plugins = await loadPlugins({
    engine,
    specifiers: options.plugins ?? [],
    baseDir: options.dataDir,
    config: options.plugin ?? {},
    log: options.log ?? ((message) => process.stderr.write(message + "\n")),
  });

  const dispatcher = new Dispatcher(engine, {
    agents: options.agents,
    maxParallel: options.maxParallel,
    dataDir: options.dataDir,
    url,
    binDir: options.binDir,
    env: { TJORCH_HOME: options.dataDir },
    tickMs: options.tickMs,
    run: options.run,
  });
  dispatcher.start();

  return {
    url,
    engine,
    operatorToken: token,
    plugins,
    async close() {
      await dispatcher.stop();
      await plugins.idle();
      await new Promise<void>((resolve) => api.close(() => resolve()));
      db.close();
    },
  };
}
