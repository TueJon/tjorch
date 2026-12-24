import { statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { agentdock } from "@tjorch/agentdock";
import { openDb, signed } from "@tjorch/core";
import { doorOf } from "./address.js";
import { lockDirectory, protect, type Kept } from "./directory.js";
import { Identity, RUNNER_DATABASE, serverOf } from "./identity.js";
import { openMachine, type Machine, type MachineOptions, type MachineSettings } from "./machine.js";
import { connectTo } from "./socket.js";

const KEPT: Kept = { directories: ["turns"], files: ["config.toml"], databases: ["runner.db", "runner.lock"] };

/** The data directory of a runner by itself, held by this process until it is closed. */
export interface RunnerHome {
  db: DatabaseSync;
  identity: Identity;
  /** Files an agent that runs as another user must not be able to read. */
  secrets: string[];
  close(): void;
}

/** Refuses a directory that is not one for a runner, or is held by one. Makes nothing. */
export function checkRunnerHome(dataDir: string): void {
  const there = (name: string) => statSync(join(dataDir, name), { throwIfNoEntry: false });
  // Two sets of records for one set of worktrees: neither could tell what the other one has left.
  if (there("tjorch.db")?.size) throw new Error(`${dataDir} is the data directory of a server; a runner by itself needs one of its own, named by TJORCH_HOME`);
  if (there("runner.lock")) lockDirectory(dataDir, "runner.lock")();
}

export function openRunnerHome(dataDir: string, { agents }: Pick<MachineSettings, "agents">): RunnerHome {
  checkRunnerHome(dataDir);
  const secrets = protect(dataDir, Object.values(agents).some((agent) => agent.user), KEPT);
  const unlock = lockDirectory(dataDir, "runner.lock");
  try {
    const db = openDb(join(dataDir, "runner.db"), undefined, RUNNER_DATABASE);
    return { db, identity: new Identity(db), secrets, close: () => (db.close(), unlock()) };
  } catch (err) {
    unlock();
    throw err;
  }
}

/** Starts a runner by itself, for the server that has let it in. */
export async function runAlone(options: MachineSettings & Pick<MachineOptions, "dataDir" | "binDir" | "killGraceMs" | "docks" | "log">): Promise<{ server: string; close: Machine["stop"] }> {
  const { dataDir, log } = options;
  if (serverOf(dataDir) === null) throw new Error("no server has let this machine in yet; `tjorch runner invite` at the server prints the command for it");
  if (!options.docks) await agentdock().check();
  const { db, identity, secrets, close } = openRunnerHome(dataDir, options);
  try {
    const { id } = identity;
    const { server, key } = identity.paired!;
    const { address, host } = doorOf(server);
    const machine = await openMachine({
      ...options,
      id,
      db,
      secrets,
      url: () => server,
      dial: () => connectTo(address),
      sign: (nonce) => signed(key, { host, nonce, runner: id }),
      connection: (why) => log(why === null ? `connected to ${server}` : `no connection to ${server}: ${why}`),
    });
    await machine.start();
    return { server, close: () => machine.stop().finally(close) };
  } catch (err) {
    close();
    throw err;
  }
}
