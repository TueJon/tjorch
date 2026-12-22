import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { Automations, Checks, Dispatcher, Engine, directoryProvider, openDb, type AgentConfig } from "@tjorch/core";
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
  defaultAgent?: string;
  pluginRetryMs?: number;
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

/**
 * One server per data directory: a second one would treat the first one's running agents as
 * leftovers. The lock names the owning process and is taken over only if that process is gone.
 */
function lockDataDir(dataDir: string): () => void {
  const file = join(dataDir, "server.lock");
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, "utf8").trim());
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = pid !== process.pid;
    } catch {
      // the previous server is gone
    }
    if (alive) throw new Error(`tjorch is already running on ${dataDir} (process ${pid})`);
  }
  writeFileSync(file, String(process.pid));
  return () => rmSync(file, { force: true });
}

/** Starts tjorch: database, API and dispatcher in one process. */
export async function serve(options: ServeOptions): Promise<Running> {
  const host = options.host ?? "127.0.0.1";
  mkdirSync(options.dataDir, { recursive: true });
  const unlock = lockDataDir(options.dataDir);
  const db = openDb(join(options.dataDir, "tjorch.db"));
  const engine = new Engine(db, { turnBudget: options.turnBudget });
  const token = operatorToken(options.dataDir);

  const allowedHosts: string[] = [];
  const api: Server = createApi({ engine, dataDir: options.dataDir, operatorToken: token, allowedHosts, agents: Object.keys(options.agents), defaultAgent: options.defaultAgent });
  await new Promise<void>((resolve, reject) => {
    api.once("error", reject);
    api.listen(options.port ?? 4580, host, resolve);
  });
  const address = api.address();
  const port = typeof address === "object" && address ? address.port : options.port!;
  allowedHosts.push(`${host}:${port}`, `localhost:${port}`);
  const url = `http://${host}:${port}`;
  writeFileSync(join(options.dataDir, "url"), url + "\n");

  const checks = new Checks(engine);
  const plugins = await loadPlugins({
    engine,
    checks,
    specifiers: options.plugins ?? [],
    baseDir: options.dataDir,
    config: options.plugin ?? {},
    log: options.log ?? ((message) => process.stderr.write(message + "\n")),
    retryMs: options.pluginRetryMs,
  });

  const automations = new Automations(engine);
  const dispatcher = new Dispatcher(engine, {
    agents: options.agents,
    maxParallel: options.maxParallel,
    dataDir: options.dataDir,
    url,
    binDir: options.binDir,
    tickMs: options.tickMs,
    killGraceMs: options.run?.killGraceMs,
    providers: [directoryProvider({ worktreeRoot: join(options.dataDir, "worktrees") }), ...plugins.providers],
    onTick: () => {
      checks.poll();
      automations.runDue();
    },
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
      plugins.close();
      await new Promise<void>((resolve) => api.close(() => resolve()));
      db.close();
      unlock();
    },
  };
}
