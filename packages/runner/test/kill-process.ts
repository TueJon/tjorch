/**
 * A server, a runner, or the two in one process, for `kill.test.ts` to kill: `node kill-process.ts <server|runner|both>`
 * in the directory that has the databases. The runner is the one named in the environment. It runs the compiled packages.
 */
import { appendFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { Accounts, Dispatcher, Engine, openDb, pair, person, Runners, type Docks, type End, type FromRunner, type ToRunner } from "@tjorch/core";
import { Checkouts, Here, Runner, RunnerRecords } from "../dist/index.js";

const role = process.argv[2] as "server" | "runner" | "both";
const root = process.cwd();
const log = (message: string) => appendFileSync("log", `${new Date().toISOString()} ${role}: ${message}\n`);
const docks: Docks = {
  list: () => [],
  find: (id) => ({ id, title: id, directory: id, attachable: true }),
  open: async (dock) => ({ directory: dock }),
  command: async (cwd, { command, args }) => ({ command, args, cwd, env: {} }),
};
const agents = { fake: { command: `${root}/agent` } };

/** Messages as lines of a socket. */
const end = <Sent, Got>(socket: Socket): End<Sent, Got> => ({
  send: (message) => void socket.write(`${JSON.stringify(message)}\n`),
  close: () => socket.destroy(),
  open: ({ message, closed }) => {
    createInterface({ input: socket }).on("line", (line) => socket.destroyed || message(JSON.parse(line) as Got)).on("error", () => {});
    socket.on("error", () => {}).on("close", closed);
  },
});

function open(file: string) {
  const engine = new Engine(openDb(file), { docks, holdSeconds: 0, turnBudget: null });
  const accounts = new Accounts(engine, { fake: { parallel: 10 } });
  const records = new RunnerRecords(engine.db);
  const here = new Here({ agents, docks, checkouts: new Checkouts(records, `${root}/worktrees`, log), accountEnv: () => ({}), dataDir: `${root}/${role}`, url: () => "", passEnv: ["ROOT"], killGraceMs: 200, log });
  return { engine, accounts, here, records };
}

/** The agents have no server to call: they ask with a file, and wait until it is gone. And a person starts again what fails. */
function answer(engine: Engine): void {
  for (const ask of readdirSync("asks")) {
    const [turn, token] = ask.split(".") as [string, string];
    try {
      engine.endWith(Number(turn), token, existsSync("enough") ? { kind: "done", result: "r" } : { kind: "fresh", notes: "n" });
    } catch (err) {
      log(`turn ${turn} may not end: ${(err as Error).message}`);
    }
    rmSync(`asks/${ask}`);
  }
  for (const { task_id, reason } of engine.all("select task_id, reason from waits where closed_at is null and kind = 'person'")) {
    log(`task ${task_id} asks: ${reason}`);
    engine.restart(task_id as number, person("jo"));
  }
}

const stops: Array<() => Promise<unknown>> = [];
let dial = () => new Promise<End<FromRunner, ToRunner>>((resolve, reject) => {
  const socket = connect("line").on("error", reject).on("connect", () => resolve(end(socket)));
});
const own = open(role === "runner" ? "runner.db" : "server.db");
if (role !== "runner") {
  const { engine, accounts, here } = own;
  const runners = new Runners(engine, accounts, log);
  if (role === "both") {
    dial = async () => {
      const [there, here] = pair<FromRunner, ToRunner>();
      runners.accept(here);
      return there;
    };
  } else {
    rmSync("line", { force: true });
    createServer((socket) => runners.accept(end(socket))).listen("line");
  }
  const dispatcher = new Dispatcher(engine, { accounts, runners, services: here, tickMs: 30, onTick: () => answer(engine), log });
  void dispatcher.start();
  stops.push(() => dispatcher.stop());
}
if (role !== "server") {
  const runner = new Runner({ id: role === "both" ? own.engine.firstRunner() : process.env.RUNNER!, records: own.records, dial, launcher: own.here, places: 4, log });
  void runner.start();
  stops.push(() => runner.stop());
}
process.on("SIGTERM", () => void Promise.all(stops.map((stop) => stop())).then(() => process.exit(0)));
