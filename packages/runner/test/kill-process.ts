/**
 * A server, a runner, or the two in one process, for `kill.test.ts` to kill: `node kill-process.ts <server|runner|both>`
 * in the directory that has the databases. The runner is the one named in the environment, and so is the socket at which it
 * looks for the server. It runs the compiled packages.
 */
import { appendFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { Accounts, AgentCalls, Dispatcher, Engine, openDb, pair, person, Runners, type Docks } from "@tjorch/core";
import { WebSocketServer } from "ws";
import { Checkouts, connectTo, Here, listen, overSocket, Runner, RunnerRecords } from "../dist/index.js";

const role = process.argv[2] as "server" | "runner" | "both";
const root = process.cwd();
const log = (message: string) => appendFileSync("log", `${new Date().toISOString()} ${role}: ${message}\n`);
const docks: Docks = {
  list: () => ["a", "b"].map((id) => ({ id: `${root}/${id}`, title: id, directory: `${root}/${id}`, attachable: true })),
  open: async (dock) => ({ directory: dock }),
  command: async (cwd, { command, args }) => ({ command, args, cwd, env: {} }),
};
const agents = { fake: { command: `${root}/agent` } };

let desk = "";
function open(file: string) {
  const engine = new Engine(openDb(file), { holdSeconds: 0, turnBudget: null });
  const accounts = new Accounts(engine);
  const records = new RunnerRecords(engine.db);
  const here = new Here({ agents, docks, dock: "", checkouts: new Checkouts(records, `${root}/worktrees`, log), logins: { fake: { parallel: 10 } }, dataDir: `${root}/${role}`, url: () => "", desk: () => desk, passEnv: ["ROOT"], killGraceMs: 200, log });
  return { engine, accounts, here, records };
}

/** A person who starts again what fails. */
function answer(engine: Engine): void {
  for (const { task_id, reason } of engine.all("select task_id, reason from waits where closed_at is null and kind = 'person'")) {
    log(`task ${task_id} asks: ${reason}`);
    engine.restart(task_id as number, person("jo"));
  }
}

const stops: Array<() => Promise<unknown>> = [];
const pulse = { pingMs: 250, silentMs: 1500 };
let dial = () => connectTo(`ws+unix:${root}/${process.env.LINE}:/`, pulse);
const own = open(role === "runner" ? "runner.db" : "server.db");
if (role !== "runner") {
  const { engine, accounts } = own;
  const runners = new Runners(engine, accounts, new AgentCalls(engine, { full: () => null, log }), log);
  if (role === "both") {
    dial = async () => {
      const [there, here] = pair();
      runners.accept(here, null);
      return there;
    };
  } else {
    rmSync("door", { force: true });
    new WebSocketServer({ server: createServer().listen("door") }).on("connection", (socket) => runners.accept(overSocket(socket, pulse), null));
  }
  const dispatcher = new Dispatcher(engine, { accounts, runners, tickMs: 30, onTick: () => answer(engine), log });
  void dispatcher.start();
  stops.push(() => dispatcher.stop());
}
if (role !== "server") {
  const runner = new Runner({ id: role === "both" ? own.engine.firstRunner() : process.env.RUNNER!, records: own.records, dial, launcher: own.here, places: 4, log });
  desk = (await listen(runner.desk)).url;
  void runner.start();
  stops.push(() => runner.stop());
}
process.on("SIGTERM", () => void Promise.all(stops.map((stop) => stop())).then(() => process.exit(0)));
