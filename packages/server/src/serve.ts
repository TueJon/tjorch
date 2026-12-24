import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Accounts, AgentCalls, Automations, broughtBack, BUILD, Checks, Dispatcher, Engine, Inquiries, Pairing, Runners, Terminals, commitCheck, countOn, forgetFiles, openDb, pair, VERSION, within } from "@tjorch/core";
import { leftBehind, lockDirectory, openMachine, protect, type Machine, type MachineOptions, type MachineSettings } from "@tjorch/runner";
import type { TextLimits } from "@tjorch/client";
import { agentdock, AGENTDOCK_VERSION } from "@tjorch/agentdock";
import { Absences } from "./absences.js";
import { createApi } from "./api.js";
import { Backups, damagedDatabase } from "./backups.js";
import { Gate } from "./gate.js";
import { PUSH_KEY, SERVER_LOCK, whyNoServer } from "./home.js";
import { AllowedHosts } from "./hosts.js";
import { Authentication } from "./identity.js";
import { Memory } from "./memory.js";
import { People } from "./people.js";
import { PluginHttp } from "./plugin-http.js";
import { PLUGIN_DATA, Plugins } from "./plugins.js";
import { Push, type PushOptions } from "./push/push.js";
import { Storage } from "./storage.js";
import { serveSockets } from "./sockets.js";
import { TerminalClients } from "./terminal.js";
import { createUi } from "./ui.js";

/** Those of a machine with agents are for the runner within the server. */
export interface ServeOptions extends MachineSettings, Pick<MachineOptions, "binDir" | "docks"> {
  dataDir: string;
  /** Whether agents run here, on the machine of the server. Default true; otherwise only where a runner has been paired with it. */
  runner?: boolean;
  /** Who the holder of the operator token is, and whom tasks work for when nobody else is named. Default: the OS user. */
  person?: string;
  port?: number;
  host?: string;
  /** Turns, and tokens, a task started by a person or an automation may use together with the tasks created from it. */
  turnBudget?: number | null;
  tokenBudget?: number | null;
  /** A turn continues its session only this soon after the last one, and only below this context size. Defaults 30 and 60,000. */
  resumeWithinMinutes?: number;
  resumeBelowTokens?: number;
  /** How long an answer or a message is held, so that it can be taken back. Default 8. */
  holdSeconds?: number;
  /** Limits of the texts people read about a task, where they differ from the defaults. */
  texts?: Partial<TextLimits>;
  /** The events of a task go this long after its end, those of no task when they are as old. Null, the default: never. */
  keepEventsDays?: number | null;
  /** The output of the turns and the attachments go this long after the end of their task. Null, the default: never. */
  keepFilesDays?: number | null;
  /** Deadline of a wait that names none: 24 hours, and a week where a person has to act. */
  waitHours?: number;
  personWaitHours?: number;
  /** What takes the messages for the phones of people. For tests; a server always sends to the push services on the internet. */
  sendPush?: PushOptions["post"];
  /** Directory with the built files of another web UI than the one that comes along; relative to the data directory. */
  ui?: string;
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
  /** How long a stopping server waits for checks and plugins. Default 5000. */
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
  /** Resolves when a stop was asked for through the API and the turns it waited for are over. Whoever started the server then closes it. */
  stopRequested: Promise<void>;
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
  const token = readFileSync(file, "utf8").trim();
  // Left empty by a full disk, it would let in whoever presents nothing.
  if (token.length < 20) throw new Error(`${file} is empty or too short to be safe; delete it, and the next start makes a new one`);
  return token;
}

const KEPT = {
  directories: ["turns", "attachments", PLUGIN_DATA],
  files: ["operator-token", PUSH_KEY, "config.toml"],
  databases: ["tjorch.db", SERVER_LOCK],
};

/**
 * Starts tjorch: database, API and dispatcher in one process. The port is bound first, so clients
 * get answers while leftovers of a previous process are cleaned up; no turn starts before that is done.
 */
export async function serve(options: ServeOptions): Promise<Running> {
  const { runner: builtIn = true, dataDir } = options;
  const whyNot = whyNoServer(dataDir);
  if (whyNot) throw new Error(whyNot);
  // Before anything is created: without agentdock no task could ever start.
  if (builtIn && !options.docks) await agentdock().check();
  const host = options.host ?? "127.0.0.1";
  const ui = createUi(options.ui && resolve(dataDir, options.ui));
  const log = options.log ?? ((message: string) => process.stderr.write(message + "\n"));
  const secrets = [...protect(dataDir, builtIn && Object.values(options.agents).some((agent) => agent.user), KEPT), join(dataDir, "backups"), ...leftBehind(dataDir)];
  const unlock = lockDirectory(dataDir, SERVER_LOCK);
  const backups = new Backups({ dataDir, keep: options.keepBackups ?? 0, minFreeGb: options.minFreeGb ?? 0, maxBytes: options.maxStorageGb ? (options.maxStorageGb * 1e9) / 4 : Infinity, log });
  let db: DatabaseSync;
  try {
    db = openDb(join(dataDir, "tjorch.db"), backups.beforeMigration);
  } catch (err) {
    unlock();
    throw damagedDatabase(dataDir, err);
  }
  const turns = join(dataDir, "turns");
  const attachments = join(dataDir, "attachments");
  const worktrees = join(dataDir, "worktrees");
  const engine = new Engine(db, { log, attachmentsDir: attachments, operator: options.person ?? userInfo().username, holdSeconds: options.holdSeconds, texts: options.texts, waitHours: options.waitHours, personWaitHours: options.personWaitHours, turnBudget: options.turnBudget, tokenBudget: options.tokenBudget, resumeWithinMinutes: options.resumeWithinMinutes, resumeBelowTokens: options.resumeBelowTokens });
  try {
    const mended = engine.mend();
    if (mended) log(`${mended} stored values could not be read and are empty now; the events \`record.mended\` have them`);
    await countOn(engine, { turns, attachments, tasks: worktrees });
    engine.attachments.begin();
  } catch (err) {
    db.close();
    unlock();
    throw damagedDatabase(dataDir, err);
  }
  const token = operatorToken(dataDir);
  const login = options.login ?? "password";
  const allowed = new AllowedHosts(options.publicUrls);
  const authentication = new Authentication(new People(engine, login, log), login, { token, person: engine.operator }, allowed, log);
  const checks = new Checks(engine, { intervalSeconds: options.checkIntervalSeconds });
  const accounts = new Accounts(engine);
  let url!: string;
  const calls = new AgentCalls(engine, { full: () => storage.full, log });
  const runners = new Runners(engine, accounts, calls, log);
  checks.register("git:commit", commitCheck(runners));
  const pairing = new Pairing(engine, runners, builtIn);
  const own = builtIn ? pairing.buildIn() : null;
  const copiedAt = broughtBack(db);
  if (copiedAt) {
    const runners = pairing.list().filter((runner) => !runner.builtIn && runner.revokedAt === null);
    log(
      `this database is a copy from ${copiedAt}. Whoever was removed or revoked since then is let in again; do that once more: people (\`tjorch person list\`)` +
        (runners.length > 0 ? ` and runners (\`tjorch runner revoke\`): ${runners.map(({ name }) => name).join(", ")}` : ""),
    );
  }
  let machine: Machine | undefined;
  if (own !== null) {
    try {
      machine = await openMachine({
        ...options,
        minFreeGb: 0, // the gate looks at this disk, for the turns of all machines
        keepFilesDays: null, // the server removes what is in its directory, after the end of the task
        id: own,
        db,
        dial: async () => {
          const [there, end] = pair();
          runners.accept(end, null);
          return there;
        },
        before: engine.spaces.firstDock(),
        url: () => url,
        secrets,
        killGraceMs: options.run?.killGraceMs,
        connection: (why) => why !== null && log(`the runner of this server has lost it: ${why}`),
        log,
      });
    } catch (err) {
      db.close();
      unlock();
      throw damagedDatabase(dataDir, err);
    }
  }
  const automations = new Automations(engine, runners);
  const pluginHttp = new PluginHttp({ engine, authentication, allowed, log, answerTimeoutMs: options.pluginAnswerMs });
  const plugins = new Plugins({ engine, checks, automations, accounts, authentication, http: pluginHttp, publicUrl: allowed.public, specifiers: options.plugins ?? [], dataDir, config: options.plugin ?? {}, log, retryMs: options.pluginRetryMs });
  const push = new Push({ engine, keyFile: join(dataDir, PUSH_KEY), address: allowed.secure, log, post: options.sendPush });
  let dispatcher!: Dispatcher;
  const clients = new TerminalClients({ engine, runners, terminals: new Terminals(engine, runners) });

  const gate = new Gate({ engine, dataDir, minFreeGb: options.minFreeGb ?? 0, running: () => dispatcher.activeTurns, log });
  const storage: Storage = new Storage({ engine, pairing, runners, dataDir, maxGb: options.maxStorageGb ?? 0, copies: () => backups.bytes(), log });
  const memory = new Memory(engine, dataDir, log);
  const absences = new Absences(engine, runners, log);
  const inquiries = new Inquiries({ engine, runners, accounts, running: (runner, account) => dispatcher.running(runner, account), log });

  const api: Server = createApi({
    engine,
    automations,
    checks,
    accounts,
    runners,
    pairing,
    dispatcher: () => dispatcher,
    agentdock: AGENTDOCK_VERSION,
    plugins,
    pluginHttp,
    push,
    ui,
    authentication,
    allowed,
    gate,
    backups,
    storage,
    memory,
    absences,
    metricsToken: options.metricsToken,
    version: VERSION,
    build: BUILD,
    log,
  });
  serveSockets(api, { terminals: clients, runners, authentication, allowed });
  await new Promise<void>((resolve, reject) => {
    api.once("error", (err: NodeJS.ErrnoException) => reject(err.code === "EADDRINUSE" ? new Error(`another program listens on ${host}:${options.port ?? 4580}; end it, or name another \`port\` in config.toml`) : err));
    api.listen(options.port ?? 4580, host, resolve);
  });
  const address = api.address();
  const port = typeof address === "object" && address ? address.port : options.port!;
  allowed.add(`${host}:${port}`, `localhost:${port}`);
  url = `http://${host}:${port}`;
  writeFileSync(join(dataDir, "url"), url + "\n");

  let prunedAt = 0;
  let forgetting = false;
  let sweptAt = 0;
  dispatcher = new Dispatcher(engine, {
    runners,
    accounts,
    tickMs: options.tickMs,
    log,
    hold: () => gate.reason,
    onTick: () => {
      gate.look();
      storage.look();
      memory.look();
      absences.look();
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
  const started = own === null ? undefined : Promise.all([machine!.start(), runners.heard(own)]);
  // Without a machine there is no space yet, and a plugin could not create a task. Later it need not wait until what an earlier start has left behind is ended.
  if (own !== null && !engine.machines.of(own)) await started;
  await plugins.start();
  memory.begin();
  // So far there was time to wait for another program that writes. From now on everything would stand still meanwhile, and whatever is refused is tried again.
  db.exec("pragma busy_timeout = 250");
  if (!authentication.kind) log(`nobody but the operator can log in: config.toml names "${login}" as the login, and no plugin of that name provides one`);
  await Promise.all([started, dispatcher.start()]);

  return {
    url,
    engine,
    automations,
    checks,
    operatorToken: token,
    plugins,
    stopRequested: gate.stopNow,
    async close() {
      gate.close();
      storage.close();
      await Promise.all([backups.close(), push.close()]);
      automations.stop();
      clients.closeAll();
      await Promise.all([dispatcher.stop(), machine?.stop()]);
      // Checks and plugins get a moment to finish. A hanging one must not keep the server from stopping.
      await within(Promise.all([checks.idle(), plugins.idle()]), options.stopWithinMs ?? 5000, "plugins").catch((err: Error) => log(`stopping anyway: ${err.message}`));
      await plugins.close();
      for (const event of mistakes) process.off(event, uncaught);
      // Nobody gets in any more, and it is over when the last connection is: those of the runners do not end by themselves.
      const over = new Promise<void>((resolve) => api.close(() => resolve()));
      api.closeAllConnections();
      runners.close();
      await over;
      db.close();
      unlock();
    },
  };
}
