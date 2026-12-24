// How the server does when it is busy, over the database of a year: 100 open tasks, 20 agents that print a lot, and
// 30 clients with open streams that ask for something all the time. `pnpm build && pnpm load-test`; about a minute.
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { TjorchClient } from "../packages/client/dist/index.js";
import { Dispatcher } from "../packages/core/dist/index.js";
import { serve } from "../packages/server/dist/index.js";
import { fillWithAYear } from "../packages/server/test/a-year.ts";

const CLIENTS = 30;
const AGENTS = 20;
const SECONDS = 30;
/** Each agent prints a line of 500 characters this often, and ends its turn after a while. */
const LINE_EVERY_MS = 10;
const TURN_SECONDS = 12;
/** Between two calls of a client. */
const THINK_MS = 200;

const AGENT = `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
readFileSync(0);
const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
say({ type: "system", subtype: "init", session_id: "s" + process.pid });
let n = 0;
const timer = setInterval(() => say({ type: "assistant", message: { id: "m" + ++n, content: [{ type: "text", text: "x".repeat(500) }], usage: { input_tokens: n, output_tokens: 10 } } }), ${LINE_EVERY_MS});
setTimeout(() => {
  clearInterval(timer);
  execFileSync("tjorch", ["turn", "wait", "a moment", "--until", "+1s", "--notes", "n"]);
  say({ type: "result", subtype: "success", result: "ok" });
}, ${TURN_SECONDS * 1000});
`;

/** Beside them, one after the other, tasks whose agent only notes how long after the order it was there. */
const QUICK_EVERY_MS = 500;
const QUICK_AGENTS = 5;
const QUICK_AGENT = `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [, ordered] = /Ordered at (\\d+)/.exec(readFileSync(0, "utf8"));
appendFileSync(join(import.meta.dirname, "starts"), Math.round(performance.timeOrigin - ordered) + "\\n");
execFileSync("tjorch", ["turn", "done", "started"]);
console.log(JSON.stringify({ type: "result", subtype: "success", result: "ok" }));
`;

/** What a share of the values stays below. */
const share = (values: number[], of: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * of))] ?? NaN;
const row = (name: string, values: number[]) => ({ [name]: { calls: values.length, "p50 ms": round(share(values, 0.5)), "p95 ms": round(share(values, 0.95)), "max ms": round(share(values, 1)) } });
const round = (value: number) => Math.round(value * 10) / 10;

interface ServerSays {
  ready?: { url: string; token: string; seconds: number };
  stats?: { ticks: number[]; loop: { p50: number; p99: number; max: number }; rssMb: number; turns: number };
}

/** The server, in a process of its own, so that nothing the clients do is counted. */
async function runServer(dataDir: string): Promise<void> {
  const agent = join(dataDir, "agent.mjs");
  writeFileSync(agent, AGENT, { mode: 0o755 });
  const quick = join(dataDir, "quick.mjs");
  writeFileSync(quick, QUICK_AGENT, { mode: 0o755 });
  const began = Date.now();
  let measuredSince: Date | null = null;
  const ticks: number[] = [];
  const tick = Dispatcher.prototype.tick;
  Dispatcher.prototype.tick = function (this: Dispatcher) {
    const start = performance.now();
    tick.call(this);
    if (measuredSince) ticks.push(performance.now() - start);
  };
  const server = await serve({ dataDir, port: 0, person: "jo", holdSeconds: 0, maxParallel: AGENTS + QUICK_AGENTS, turnBudget: null, agents: { claude: { adapter: "claude", command: agent }, quick: { adapter: "claude", command: quick } }, accounts: { claude: { parallel: AGENTS }, quick: { parallel: QUICK_AGENTS } }, binDir: join(import.meta.dirname, "../packages/cli/bin"), run: { killGraceMs: 500 } });
  server.engine.pause("filling the database", { kind: "person", id: "jo" });
  fillWithAYear(server.engine, server.automations, "claude", dataDir);
  server.engine.unpause({ kind: "person", id: "jo" });
  const say = (message: ServerSays) => process.send!(message);
  say({ ready: { url: server.url, token: server.operatorToken, seconds: (Date.now() - began) / 1000 } });
  const loop = monitorEventLoopDelay({ resolution: 5 });
  process.on("message", async (message) => {
    if (message === "measure") return (measuredSince = new Date()), void loop.enable();
    loop.disable();
    const ms = (ns: number) => round(ns / 1e6);
    say({ stats: { ticks, loop: { p50: ms(loop.percentile(50)), p99: ms(loop.percentile(99)), max: ms(loop.max) }, rssMb: Math.round(process.memoryUsage().rss / 1e6), turns: server.engine.one("select count(*) n from turns where started_at > ?", measuredSince!.toISOString())!.n as number } });
    await server.close();
    process.exit(0);
  });
}

async function runClients(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "tjorch-load-"));
  const dataDir = join(home, "data");
  mkdirSync(dataDir);
  const server = fork(import.meta.filename, [dataDir], { env: { ...process.env, AGENTDOCK_REGISTRY: join(home, "docks.json"), AGENTDOCK_STATE_DIR: join(home, "state") } });
  const next = async () => ((await once(server, "message")) as [ServerSays])[0];
  const { ready } = await next();
  console.log(`the database is filled after ${Math.round(ready!.seconds)} seconds; measuring for ${SECONDS}`);
  const api = new TjorchClient(ready!);
  const running = async () => (await api.tasks({ state: "running", limit: 200 })).items;
  while ((await running()).length < AGENTS) await new Promise((r) => setTimeout(r, 200));
  const open = (await api.tasks({ limit: 200 })).items;

  const calls: Record<string, (i: number) => Promise<unknown>> = {
    "GET /health": () => fetch(`${ready!.url}/health`).then((res) => res.text()),
    status: () => api.status(),
    "open tasks": () => api.tasks({ limit: 200 }),
    "one task": (i) => api.task(open[i % open.length]!.id),
    "finished tasks": () => api.tasks({ state: "done,closed" }),
    "open questions": () => api.decisions(),
    waits: () => api.waits(),
    search: () => api.search("invoice site"),
    "usage of a month": () => api.usage({ by: ["day"] }),
    "new task": (i) => api.createTask({ goal: `Load ${i}`, writes: [] }),
    message: (i) => api.message(open[i % open.length]!.id, "one more thing"),
  };
  const times: Record<string, number[]> = Object.fromEntries(Object.keys(calls).map((name) => [name, []]));
  const over = new AbortController();
  let entries = 0;
  const events: Record<string, number> = {};
  const refused: Record<string, number> = {};
  const until = Date.now() + SECONDS * 1000;
  const quiet = (err: unknown) => {
    if (!over.signal.aborted) throw err;
  };
  const client = async (n: number) => {
    const follow = async () => {
      for await (const { kind } of api.followEvents(undefined, over.signal)) events[kind] = (events[kind] ?? 0) + 1;
    };
    /** Watches one running turn after the other. */
    const watch = async () => {
      while (!over.signal.aborted) {
        const now = await running();
        const turn = now.length ? (await api.turns(now[n % now.length]!.id)).items[0] : undefined;
        if (turn) for await (const _ of api.followOutput(turn.id, 0, over.signal)) entries++;
        else await new Promise((r) => setTimeout(r, 200));
      }
    };
    void follow().catch(quiet);
    void watch().catch(quiet);
    for (let i = n; Date.now() < until; i++) {
      const [name, call] = Object.entries(calls)[i % Object.keys(calls).length]!;
      const start = performance.now();
      await call(i).then(() => times[name]!.push(performance.now() - start), (err: Error) => (refused[`${name}: ${err.message}`] = (refused[`${name}: ${err.message}`] ?? 0) + 1));
      await new Promise((r) => setTimeout(r, Math.random() * 2 * THINK_MS));
    }
  };
  const orderStarts = async () => {
    for (; Date.now() < until; await new Promise((r) => setTimeout(r, QUICK_EVERY_MS))) await api.createTask({ goal: `Ordered at ${Date.now()}`, agent: "quick", writes: [] });
  };
  server.send("measure");
  await Promise.all([orderStarts(), ...Array.from({ length: CLIENTS }, (_, n) => client(n))]);
  const said = next();
  over.abort();
  server.send("stop");
  const { stats } = await said;
  const starts = readFileSync(join(dataDir, "starts"), "utf8").trim().split("\n").map(Number);
  console.table(Object.assign({}, ...Object.entries(times).map(([name, values]) => row(name, values)), row("a tick", stats!.ticks), row("until an agent starts", starts)));
  const sum = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`${sum(events)} events and ${entries} lines of output reached the clients; ${stats!.turns} turns were started; ${sum(refused)} calls were refused`);
  for (const counts of [events, refused]) for (const [what, n] of Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 4)) console.log(`  ${n} × ${what}`);
  console.log(`the server's event loop was late by ${stats!.loop.p50} ms (p50), ${stats!.loop.p99} ms (p99), ${stats!.loop.max} ms (max); it uses ${stats!.rssMb} MB`);
  await once(server, "exit");
  rmSync(home, { recursive: true, force: true });
}

if (process.argv[2]) await runServer(process.argv[2]);
else await runClients();
