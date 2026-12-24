import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { agentdock } from "@tjorch/agentdock";
import { openDb, signed } from "@tjorch/core";
import { doorOf } from "./address.js";
import { lockDirectory, protect, type Kept } from "./directory.js";
import { Identity, RUNNER_DATABASE, serverOf } from "./identity.js";
import { openMachine, type Machine, type MachineOptions, type MachineSettings } from "./machine.js";
import { connectTo } from "./socket.js";
import { RUNNER_LOCK, RunnerState } from "./state.js";

/** Where a command line in this directory keeps the login of a person (`tjorch login`). The runner has no use for it, but keeps its agents from it. */
export const LOGIN_FILE = "login.json";

const KEPT: Kept = { directories: ["turns"], files: ["config.toml", LOGIN_FILE], databases: ["runner.db", RUNNER_LOCK] };

/** What a server that moves leaves in a data directory: itself, where it has gone away from; where it comes to, what is on its way in, and what was there before. */
export const [MOVED, INCOMING, REPLACED] = ["moved", "incoming", "before-import-"] as const;
/** Those that stay there. They hold what a server holds, keys and the hashes of passwords. */
export const leftBehind = (dataDir: string): string[] => readdirSync(dataDir).filter((name) => name === MOVED || name.startsWith(REPLACED)).map((name) => join(dataDir, name));

/** How often a runner looks whether somebody has asked it to stop. */
const LOOK_MS = 1000;

/** The data directory of a runner by itself, held by this process until it is closed. */
export interface RunnerHome {
  db: DatabaseSync;
  identity: Identity;
  /** Files an agent that runs as another user must not be able to read. */
  secrets: string[];
  close(): void;
}

/** Whether a data directory is that of a server, or is becoming that. */
export const isServerHome = (dataDir: string): boolean => (statSync(join(dataDir, "tjorch.db"), { throwIfNoEntry: false })?.size ?? 0) > 0 || existsSync(join(dataDir, INCOMING));

/** Refuses a directory that is not one for a runner, or is held by one. Makes nothing. */
export function checkRunnerHome(dataDir: string): void {
  // Two sets of records for one set of worktrees: neither could tell what the other one has left.
  if (isServerHome(dataDir)) throw new Error(`${dataDir} is the data directory of a server. \`tjorch server export\` moves that to another machine and leaves the agents here; a runner beside it needs a directory of its own, named by TJORCH_HOME`);
  if (existsSync(join(dataDir, RUNNER_LOCK))) lockDirectory(dataDir, RUNNER_LOCK)();
}

export function openRunnerHome(dataDir: string, { agents }: Pick<MachineSettings, "agents">): RunnerHome {
  checkRunnerHome(dataDir);
  const secrets = [...protect(dataDir, Object.values(agents).some((agent) => agent.user), KEPT), ...leftBehind(dataDir)];
  const unlock = lockDirectory(dataDir, RUNNER_LOCK);
  try {
    const db = openDb(join(dataDir, "runner.db"), undefined, RUNNER_DATABASE);
    return { db, identity: new Identity(db), secrets, close: () => (db.close(), unlock()) };
  } catch (err) {
    unlock();
    throw err;
  }
}

/** Starts a runner by itself, for the server that has let it in. `stopRequested` resolves when somebody has asked it to stop, and it is time. */
export async function runAlone(options: MachineSettings & Pick<MachineOptions, "dataDir" | "binDir" | "killGraceMs" | "docks" | "log">): Promise<{ server: string; close: Machine["stop"]; stopRequested: Promise<void> }> {
  const { dataDir, log } = options;
  if (serverOf(dataDir) === null) throw new Error("no server has let this machine in yet; `tjorch runner invite` at the server prints the command for it");
  if (!options.docks) await agentdock().check();
  const { db, identity, secrets, close } = openRunnerHome(dataDir, options);
  try {
    const { id } = identity;
    const { server, key } = identity.paired!;
    const { address, host } = doorOf(server);
    const state = new RunnerState(db);
    const machine = await openMachine({
      ...options,
      id,
      db,
      secrets,
      url: () => server,
      dial: () => connectTo(address),
      sign: (nonce) => signed(key, { host, nonce, runner: id }),
      connection: (why) => {
        log(why === null ? `connected to ${server}` : `no connection to ${server}: ${why}`);
        state.connected(why);
      },
    });
    await machine.start();
    let finishing: Promise<void> | undefined;
    let looking!: NodeJS.Timeout;
    const stopRequested = new Promise<void>((resolve) => {
      looking = setInterval(() => {
        const by = state.exchange(machine.runner.confirmed);
        if (by === null) return;
        finishing ??= machine.runner.drain().then(resolve);
        if (Date.now() >= by) resolve();
      }, LOOK_MS).unref();
    });
    return {
      server,
      stopRequested,
      close: () => {
        clearInterval(looking);
        return machine.stop().finally(() => (state.exchange(machine.runner.confirmed), close()));
      },
    };
  } catch (err) {
    close();
    throw err;
  }
}
