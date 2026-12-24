import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Accounts, AgentCalls, Automations, Checks, Dispatcher, Engine, Runners, commitCheck, countOn, forgetFiles, openDb, pair, within, type AccountConfig, type Docks, type FromRunner, type ToRunner } from "@tjorch/core";
import { Agents, Checkouts, Here, Inquiries, listen, OutputHub, Runner, RunnerRecords, type AgentConfig, type Listener } from "@tjorch/runner";
import type { TextLimits } from "@tjorch/client";
import { agentdock, AGENTDOCK_VERSION } from "@tjorch/agentdock";
import { createApi } from "./api.js";
import { Backups, damagedDatabase } from "./backups.js";
import { firstDock } from "./first-dock.js";
import { Gate } from "./gate.js";
import { AllowedHosts } from "./hosts.js";
import { Authentication } from "./identity.js";
import { Memory } from "./memory.js";
import { People } from "./people.js";
import { PluginHttp } from "./plugin-http.js";
import { PLUGIN_DATA, Plugins } from "./plugins.js";
import { Push, type PushOptions } from "./push/push.js";
import { Storage } from "./storage.js";
import { serveTerminals, Terminals } from "./terminal.js";
import { createUi } from "./ui.js";

export interface ServeOptions {
  dataDir: string;
  /** Who the holder of the operator token is, and whom tasks work for when nobody else is named. Default: the OS user. */
  person?: string;
  agents: Record<string, AgentConfig>;
  port?: number;
  host?: string;
  /** Turns running at the same time. Default 2. */
  maxParallel?: number;
  /** Limits, reserve and environment per agent account. */
  accounts?: Record<string, AccountConfig>;
  /** Turns, and tokens, a task started by a person or an automation may use together with the tasks created from it. */
  turnBudget?: number | null;
  tokenBudget?: number | null;
  /** A turn continues its session only this soon after the last one, and only below this context size. Defaults 30 and 60,000. */
  resumeWithinMinutes?: number;
  resumeBelowTokens?: number;
  /** How long an answer or a message is held, so that it can be taken back. Default 8. */
  holdSeconds?: number;
  /** The dock new spaces begin with. Default: the only one on this machine; if there is none, one is made. */
  dock?: string;
  /** Limits of the texts people read about a task, where they differ from the defaults. */
  texts?: Partial<TextLimits>;
  /** The events of a task go this long after its end, those of no task when they are as old. Null, the default: never. */
  keepEventsDays?: number | null;
  /** The output of the turns and the attachments go this long after the end of their task. Null, the default: never. */
  keepFilesDays?: number | null;
  /** Deadline of a wait that names none: 24 hours, and a week where a person has to act. */
  waitHours?: number;
  personWaitHours?: number;
  /** Directories in the place of docks. For tests; a server always uses agentdock. */
  docks?: Docks & { first: string };
  /** What takes the messages for the phones of people. For tests; a server always sends to the push services on the internet. */
  sendPush?: PushOptions["post"];
  /** Directory with the built files of another web UI than the one that comes along; relative to the data directory. */
  ui?: string;
  /** Directory with the `tjorch` executable, put on every agent's PATH. */
  binDir?: string;
  /** Names of further environment variables of the server that agents and terminals get; `NAME_*` for all with that beginning. */
  passEnv?: string[];
  /** Addresses under which a proxy, tunnel or VPN makes the server reachable, e.g. `https://tjorch.example.com`. */
  publicUrls?: string[];
  /** Below this much free space on the disk of the data directory no turn starts. Default 0: nobody looks. */
  minFreeGb?: number;
  /** The database, attachments and copies together. At 80 percent there is a warning, at 95 no new files are taken. Default 0: no limit. */
  maxStorageGb?: number;
  /** Opens `GET /metrics` for monitoring that presents it. Without it there is no such address. */
  metricsToken?: string;
  /** How many daily copies of the database are kept in `<dataDir>/backups`, beside one of each of the four weeks before. Default 0: none are made. */
  keepBackups?: number;
  tickMs?: number;
  run?: { killGraceMs?: number };
  /** How long a stopping server waits for probes, checks and plugins. Default 5000. */
  stopWithinMs?: number;
  /** Seconds between polls of a check that names no interval. Default 30. */
  checkIntervalSeconds?: number;
  /** How people log in: `password`, which is built in, or the id of a plugin. Default `password`. */
  login?: string;
  /** Plugin modules: npm package names, or paths relative to the data directory. */
  plugins?: string[];
  /** Per-plugin configuration, keyed by plugin name. */
  plugin?: Record<string, Record<string, unknown>>;
  log?: (message: string) => void;
  defaultAgent?: string;
  pluginRetryMs?: number;
  pluginAnswerMs?: number;
}

export interface Running {
  url: string;
  engine: Engine;
  automations: Automations;
  checks: Checks;
  operatorToken: string;
  plugins: Plugins;
  terminals: Terminals;
  /** Resolves when a stop was asked for through the API and the turns it waited for are over. Whoever started the server then closes it. */
  stopRequested: Promise<void>;
  close(): Promise<void>;
}

const PUSH_KEY = "push-key";
const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = (JSON.parse(readFileSync(join(HERE, "../package.json"), "utf8")) as { version: string }).version;
const COMMIT = existsSync(join(HERE, "commit")) ? readFileSync(join(HERE, "commit"), "utf8").trim() : "";
/** The version and the commit this was built from, which `pnpm build` writes beside the compiled files. */
export const BUILD = COMMIT ? `${VERSION}+${COMMIT}` : VERSION;

/** Reads the operator token of a data directory, creating it on first use (file mode 600). */
export function operatorToken(dataDir: string): string {
  const file = join(dataDir, "operator-token");
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, randomBytes(24).toString("base64url") + "\n", { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  const token = readFileSync(file, "utf8").trim();
  // Left empty by a full disk, it would let in whoever presents nothing.
  if (token.length < 20) throw new Error(`${file} is empty or too short to be safe; delete it, and the next start makes a new one`);
  return token;
}

/**
 * Keeps what the server stores to its own user, and returns the files that would give everything away.
 * Agents of another user pass through the directory to their worktrees, and see nothing on the way.
 */
function protect(dataDir: string, otherUsers: boolean): string[] {
  const directories = ["turns", "attachments", PLUGIN_DATA].map((name) => join(dataDir, name));
  for (const directory of directories) mkdirSync(directory, { recursive: true });
  chmodSync(dataDir, otherUsers ? 0o711 : 0o700);
  for (const directory of directories) chmodSync(directory, 0o700);
  const files = ["operator-token", PUSH_KEY, "config.toml", "tjorch.db", "server.lock"].map((name) => join(dataDir, name));
  // SQLite creates what is missing by the umask, and gives the files beside a database its mode. So both databases are there, and closed to others, before they are opened.
  for (const database of files.slice(-2)) closeSync(openSync(database, "a", 0o600));
  for (const file of files) if (existsSync(file)) chmodSync(file, 0o600);
  return [...files, ...directories, join(dataDir, "backups")];
}

/**
 * One server per data directory: a second one would end the first one's running agents as leftovers.
 * SQLite holds a lock of the operating system on the file, which is gone the moment the process is.
 */
function lockDataDir(dataDir: string): () => void {
  const lock = new DatabaseSync(join(dataDir, "server.lock"));
  try {
    lock.exec("pragma locking_mode = exclusive; begin exclusive");
  } catch {
    lock.close();
    throw new Error(`tjorch is already running on ${dataDir}`);
  }
  return () => lock.close();
}

/**
 * Starts tjorch: database, API and dispatcher in one process. The port is bound first, so clients
 * get answers while leftovers of a previous process are cleaned up; no turn starts before that is done.
 */
export async function serve(options: ServeOptions): Promise<Running> {
  // Before anything is created: without agentdock no task could ever start.
  const ownDocks = options.docks ? null : agentdock();
  await ownDocks?.check();
  const docks: Docks = options.docks ?? ownDocks!;
  const host = options.host ?? "127.0.0.1";
  const ui = createUi(options.ui && resolve(options.dataDir, options.ui));
  const log = options.log ?? ((message: string) => process.stderr.write(message + "\n"));
  const secrets = protect(options.dataDir, Object.values(options.agents).some((agent) => agent.user));
  const unlock = lockDataDir(options.dataDir);
  const backups = new Backups({ dataDir: options.dataDir, keep: options.keepBackups ?? 0, minFreeGb: options.minFreeGb ?? 0, maxBytes: options.maxStorageGb ? (options.maxStorageGb * 1e9) / 4 : Infinity, log });
  let db: DatabaseSync;
  try {
    db = openDb(join(options.dataDir, "tjorch.db"), backups.beforeMigration);
  } catch (err) {
    unlock();
    throw damagedDatabase(options.dataDir, err);
  }
  const turns = join(options.dataDir, "turns");
  const attachments = join(options.dataDir, "attachments");
  const worktrees = join(options.dataDir, "worktrees");
  const engine = new Engine(db, { defaultAgent: options.defaultAgent, attachmentsDir: attachments, operator: options.person ?? userInfo().username, holdSeconds: options.holdSeconds, texts: options.texts, waitHours: options.waitHours, personWaitHours: options.personWaitHours, turnBudget: options.turnBudget, tokenBudget: options.tokenBudget, resumeWithinMinutes: options.resumeWithinMinutes, resumeBelowTokens: options.resumeBelowTokens });
  let dock: string;
  try {
    const mended = engine.mend();
    if (mended) log(`${mended} stored values could not be read and are empty now; the events \`record.mended\` have them`);
    await countOn(engine, { turns, attachments, tasks: worktrees });
    engine.attachments.begin();
    dock = options.docks?.first ?? (await firstDock(docks, { named: options.dock, before: engine.spaces.firstDock(), create: () => ownDocks!.ensure(join(options.dataDir, "dock")) }));
  } catch (err) {
    db.close();
    unlock();
    throw damagedDatabase(options.dataDir, err);
  }
  const token = operatorToken(options.dataDir);
  const login = options.login ?? "password";
  const allowed = new AllowedHosts(options.publicUrls);
  const authentication = new Authentication(new People(engine, login, log), login, { token, person: engine.operator }, allowed, log);
  const checks = new Checks(engine, { intervalSeconds: options.checkIntervalSeconds });
  const accounts = new Accounts(engine, options.accounts);
  const { agents } = options;
  const hub = new OutputHub();
  const records = new RunnerRecords(db);
  const checkouts = new Checkouts(records, worktrees, log);
  let url!: string;
  let desk!: Listener;
  const here = new Here({ agents, docks, dock, checkouts, accountEnv: (account) => accounts.env(account), dataDir: options.dataDir, url: () => url, desk: () => desk.url, binDir: options.binDir, secrets, passEnv: options.passEnv, hub, killGraceMs: options.run?.killGraceMs, log });
  const calls = new AgentCalls(engine, { full: () => storage.full, log });
  const runners = new Runners(engine, accounts, calls, log);
  checks.register("git:commit", commitCheck(runners));
  const runner = new Runner({
    id: engine.firstRunner(),
    records,
    dial: async () => {
      const [there, end] = pair<FromRunner, ToRunner>();
      runners.accept(end);
      return there;
    },
    launcher: here,
    places: options.maxParallel ?? 2,
    log,
  });
  const automations = new Automations(engine, { probes: here });
  const pluginHttp = new PluginHttp({ engine, authentication, allowed, log, answerTimeoutMs: options.pluginAnswerMs });
  const plugins = new Plugins({ engine, checks, automations, accounts, authentication, http: pluginHttp, publicUrl: allowed.public, specifiers: options.plugins ?? [], dataDir: options.dataDir, config: options.plugin ?? {}, log, retryMs: options.pluginRetryMs });
  const push = new Push({ engine, keyFile: join(options.dataDir, PUSH_KEY), address: allowed.secure, log, post: options.sendPush });
  let dispatcher!: Dispatcher;
  const terminals = new Terminals({ engine, command: (taskId) => dispatcher.terminal(taskId), killGraceMs: options.run?.killGraceMs, log });

  const gate = new Gate({ engine, dataDir: options.dataDir, minFreeGb: options.minFreeGb ?? 0, running: () => dispatcher.activeTurns, log });
  const storage = new Storage({ engine, dataDir: options.dataDir, maxGb: options.maxStorageGb ?? 0, copies: () => backups.bytes(), log });
  const memory = new Memory(engine, options.dataDir, log);
  const environment = { passEnv: options.passEnv, binDirs: [options.binDir, docks.binDir].filter((dir) => dir !== undefined) };
  const running = (account: string) => dispatcher.running(engine.firstRunner(), account);
  const inquiries = new Inquiries({ agents, accounts, running, environment, log });

  const api: Server = createApi({
    engine,
    automations,
    checks,
    accounts,
    runners,
    hub,
    dispatcher: () => dispatcher,
    terminals,
    agentdock: AGENTDOCK_VERSION,
    plugins,
    pluginHttp,
    push,
    ui,
    dataDir: options.dataDir,
    authentication,
    allowed,
    known: new Agents({ agents, accounts, running, environment }),
    defaultAgent: options.defaultAgent,
    gate,
    backups,
    storage,
    memory,
    metricsToken: options.metricsToken,
    version: VERSION,
    build: BUILD,
    log,
  });
  serveTerminals(api, { terminals, authentication, allowed });
  await new Promise<void>((resolve, reject) => {
    api.once("error", (err: NodeJS.ErrnoException) => reject(err.code === "EADDRINUSE" ? new Error(`another program listens on ${host}:${options.port ?? 4580}; end it, or name another \`port\` in config.toml`) : err));
    api.listen(options.port ?? 4580, host, resolve);
  });
  const address = api.address();
  const port = typeof address === "object" && address ? address.port : options.port!;
  allowed.add(`${host}:${port}`, `localhost:${port}`);
  url = `http://${host}:${port}`;
  writeFileSync(join(options.dataDir, "url"), url + "\n");

  let prunedAt = 0;
  let forgetting = false;
  let sweptAt = 0;
  dispatcher = new Dispatcher(engine, {
    services: here,
    runners,
    accounts,
    binDir: options.binDir,
    tickMs: options.tickMs,
    log,
    hold: () => gate.reason,
    onTick: () => {
      gate.look();
      storage.look();
      memory.look();
      backups.daily(engine);
      push.tick();
      if (Date.now() - prunedAt > 3_600_000) {
        prunedAt = Date.now();
        push.sweep();
        engine.attachments.sweep();
        engine.prune();
        forgetting = Boolean(options.keepEventsDays);
        const failed = (err: Error) => log(`not everything that is over could be removed: ${err.message}`);
        if (options.keepFilesDays) forgetFiles(engine, turns, options.keepFilesDays).catch(failed);
      }
      if (forgetting) forgetting = engine.forgetEvents(options.keepEventsDays!);
      if (Date.now() - sweptAt > 60_000) (sweptAt = Date.now()), authentication.people.sweep();
      checks.poll();
      automations.runDue();
      inquiries.poll();
    },
  });
  // What a plugin throws in a timer, or a promise of its own that nobody waits for, reaches nobody and would end the server.
  // Anything else that nobody caught still does.
  const mistakes = ["uncaughtException", "unhandledRejection"] as const;
  const uncaught = (err: unknown) => {
    if (plugins.blame(err) || mistakes.some((event) => process.listenerCount(event) > 1)) return;
    for (const event of mistakes) process.off(event, uncaught);
    setImmediate(() => {
      throw err;
    });
  };
  for (const event of mistakes) process.on(event, uncaught);
  desk = await listen(runner.desk);
  const heard = runners.heard(engine.firstRunner());
  const started = runner.start();
  // Without a machine there is no space yet, and a plugin could not create a task. Later it need not wait until what an earlier start has left behind is ended.
  if (!engine.machines.of(engine.firstRunner())) await heard;
  await plugins.start();
  memory.begin();
  // So far there was time to wait for another program that writes. From now on everything would stand still meanwhile, and whatever is refused is tried again.
  db.exec("pragma busy_timeout = 250");
  if (!authentication.kind) log(`nobody but the operator can log in: config.toml names "${login}" as the login, and no plugin of that name provides one`);
  await Promise.all([started, heard, dispatcher.start()]);
  terminals.ready();

  return {
    url,
    engine,
    automations,
    checks,
    operatorToken: token,
    plugins,
    terminals,
    stopRequested: gate.stopNow,
    async close() {
      gate.close();
      storage.close();
      await Promise.all([backups.close(), push.close()]);
      await Promise.all([dispatcher.stop(), runner.stop(), inquiries.close()]);
      await desk.close();
      await terminals.closeAll();
      // Probes are ended like agents; checks and plugins get a moment to finish. A hanging one must not keep the server from stopping.
      await within(Promise.all([automations.stop(), checks.idle(), plugins.idle()]), options.stopWithinMs ?? 5000, "plugins").catch((err: Error) => log(`stopping anyway: ${err.message}`));
      await plugins.close();
      for (const event of mistakes) process.off(event, uncaught);
      api.closeAllConnections();
      await new Promise<void>((resolve) => api.close(() => resolve()));
      db.close();
      unlock();
    },
  };
}
