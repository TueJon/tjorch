import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Automations, Checks, Dispatcher, Engine, OutputHub, directoryProvider, openDb, type AgentConfig, type Limits, type WorkspaceProvider } from "@tjorch/core";
import { createApi } from "./api.js";
import { loadPlugins, type PluginHost } from "./plugins.js";
import { serveTerminals, Terminals } from "./terminal.js";

export interface ServeOptions {
  dataDir: string;
  agents: Record<string, AgentConfig>;
  port?: number;
  host?: string;
  /** Turns running at the same time. Default 2. */
  maxParallel?: number;
  /** Limits per agent account and per workspace. */
  limits?: Limits;
  /** Turns, and tokens, a task started by a person or an automation may use together with the tasks created from it. */
  turnBudget?: number | null;
  tokenBudget?: number | null;
  /** A turn continues its session only this soon after the last one, and only below this context size. Defaults 30 and 60,000. */
  resumeWithinMinutes?: number;
  resumeBelowTokens?: number;
  /** Directories offered as workspaces. Any existing directory can be used, listed or not. */
  directories?: string[];
  /** Directory with the `tjorch` executable, put on every agent's PATH. */
  binDir?: string;
  tickMs?: number;
  run?: { killGraceMs?: number };
  /** Seconds between polls of a check that names no interval. Default 30. */
  checkIntervalSeconds?: number;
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
  automations: Automations;
  checks: Checks;
  operatorToken: string;
  plugins: PluginHost;
  terminals: Terminals;
  close(): Promise<void>;
}

const VERSION = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8")) as { version: string }).version;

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

/**
 * Starts tjorch: database, API and dispatcher in one process. The port is bound first, so clients
 * get answers while leftovers of a previous process are cleaned up; no turn starts before that is done.
 */
export async function serve(options: ServeOptions): Promise<Running> {
  const host = options.host ?? "127.0.0.1";
  const log = options.log ?? ((message: string) => process.stderr.write(message + "\n"));
  mkdirSync(options.dataDir, { recursive: true });
  const unlock = lockDataDir(options.dataDir);
  const db = openDb(join(options.dataDir, "tjorch.db"));
  const engine = new Engine(db, { turnBudget: options.turnBudget, tokenBudget: options.tokenBudget, resumeWithinMinutes: options.resumeWithinMinutes, resumeBelowTokens: options.resumeBelowTokens });
  const token = operatorToken(options.dataDir);
  const checks = new Checks(engine, { intervalSeconds: options.checkIntervalSeconds });
  const automations = new Automations(engine);
  const hub = new OutputHub();
  const providers: WorkspaceProvider[] = [directoryProvider({ worktreeRoot: join(options.dataDir, "worktrees"), directories: options.directories })];
  const pluginNames: string[] = [];
  let dispatcher!: Dispatcher;
  const terminals = new Terminals({ engine, command: (taskId) => dispatcher.terminal(taskId), killGraceMs: options.run?.killGraceMs });

  const allowedHosts: string[] = [];
  const api: Server = createApi({
    engine,
    automations,
    checks,
    hub,
    dispatcher: () => dispatcher,
    terminals,
    providers: () => providers,
    plugins: () => pluginNames,
    dataDir: options.dataDir,
    operatorToken: token,
    allowedHosts,
    agents: options.agents,
    defaultAgent: options.defaultAgent,
    version: VERSION,
  });
  serveTerminals(api, { terminals, operatorToken: token, allowedHosts });
  await new Promise<void>((resolve, reject) => {
    api.once("error", reject);
    api.listen(options.port ?? 4580, host, resolve);
  });
  const address = api.address();
  const port = typeof address === "object" && address ? address.port : options.port!;
  allowedHosts.push(`${host}:${port}`, `localhost:${port}`);
  const url = `http://${host}:${port}`;
  writeFileSync(join(options.dataDir, "url"), url + "\n");

  dispatcher = new Dispatcher(engine, {
    agents: options.agents,
    providers,
    maxParallel: options.maxParallel,
    limits: options.limits,
    dataDir: options.dataDir,
    url,
    binDir: options.binDir,
    hub,
    tickMs: options.tickMs,
    killGraceMs: options.run?.killGraceMs,
    log,
    onTick: () => {
      checks.poll();
      automations.runDue();
    },
  });
  const plugins = await loadPlugins({ engine, checks, specifiers: options.plugins ?? [], baseDir: options.dataDir, config: options.plugin ?? {}, log, retryMs: options.pluginRetryMs });
  providers.push(...plugins.providers);
  pluginNames.push(...plugins.names);
  dispatcher.start();
  terminals.ready();

  return {
    url,
    engine,
    automations,
    checks,
    operatorToken: token,
    plugins,
    terminals,
    async close() {
      await dispatcher.stop();
      await terminals.closeAll();
      await Promise.all([automations.idle(), checks.idle()]);
      // Plugins get a moment to catch up; a hanging one must not keep the server from stopping.
      await Promise.race([plugins.idle(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
      plugins.close();
      api.closeAllConnections();
      await new Promise<void>((resolve) => api.close(() => resolve()));
      db.close();
      unlock();
    },
  };
}
