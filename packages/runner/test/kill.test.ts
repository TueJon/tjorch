import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine, openDb } from "@tjorch/core";
import { createTask, dockedAt, spaceAt } from "../../core/test/docks.js";
import { jo } from "../../core/test/helpers.js";
import { sleep } from "./helpers.js";

/** The server, the runner, both, or the line between them are killed so often. `TJORCH_ROUNDS=100 pnpm vitest run packages/runner/test/kill.test.ts` for a longer look. */
const ROUNDS = Number(process.env.TJORCH_ROUNDS ?? 16);
/** What each world consists of: the server and the runner in one process or apart, and then with a line between them that is a bad one or not. */
const WORLDS = ["one process", "apart", "apart", "a bad line"] as const;

/**
 * Writes down in its checkout who is at work there: itself, and a process it leaves behind. Then it looks whether
 * anybody else of whom that is written still lives. A process that has ended but was not collected yet has no environment.
 * At last it ends its turn, now and then without staying for the answer, and writes down if it was told that it may.
 */
const AGENT = `#!/bin/sh
cat > /dev/null
echo "$TJORCH_TURN" >> "$ROOT/begun"
: > at-work.$$
for other in at-work.*; do
  pid=\${other#at-work.}
  [ "$pid" = $$ ] && continue
  if grep -qz "^TJORCH_TURN=" "/proc/$pid/environ" 2> /dev/null; then echo "turn $TJORCH_TURN beside process $pid" >> "$ROOT/two"; else rm -f "$other"; fi
done
setsid sleep 60 > /dev/null 2>&1 &
: > at-work.$!
sleep 0.$(($$ % 6))
ending='{"kind":"fresh","notes":"n"}'
[ -e "$ROOT/enough" ] && ending='{"kind":"done","result":"r"}'
patience=60
[ $(($$ % 5)) = 0 ] && patience=0.01
said=$(curl -s --max-time $patience -H "authorization: Turn $TJORCH_TURN.$TJORCH_TOKEN" -H "idempotency-key: end" -d "{\\"ending\\":$ending}" "$TJORCH_RUNNER/api/v1/turn/end")
case $said in *'"ok":true'*) echo "$TJORCH_TURN" >> "$ROOT/told" ;; esac
`;

const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

/** Two checkouts with three tasks each, which go on until there is a file "enough". */
function world(runner: string | null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kill-")));
  for (const directory of ["a", "b"]) mkdirSync(join(root, directory));
  writeFileSync(join(root, "agent"), AGENT, { mode: 0o755 });
  const db = openDb(join(root, "server.db"));
  const engine = new Engine(db, { holdSeconds: 0, turnBudget: null });
  if (runner) engine.run("insert into runners (id, name) values (?, 'there')", runner);
  for (const checkout of ["a", "b"]) {
    const space = spaceAt(engine, join(root, checkout));
    if (runner) {
      dockedAt(engine, [], { runner });
      engine.run("update spaces set runner_id = ? where id = ?", runner, space);
    }
    for (let i = 0; i < 3; i++) createTask(engine, { goal: "g", agent: "fake", space }, jo);
  }
  db.close();
  return root;
}

/**
 * What lies between two machines: everything takes its time, in pieces that have nothing to do with the frames, and now and
 * then the line is cut in the middle of one, or stays open and brings nothing any more.
 */
function badLine(root: string) {
  const harms: Array<"cut" | "hold"> = []; // one after the other: on a busy machine nothing may pass before the next is due
  const harmed = { cut: 0, hold: 0 };
  const lines = createServer((runner) => {
    const server = connect(join(root, "door"));
    let held = false;
    const cut = () => (runner.destroy(), server.destroy());
    const bring = (from: Socket, to: Socket) => {
      from.on("error", cut).on("close", () => held || cut());
      from.on("data", (chunk: Buffer) => {
        if (held) return;
        from.pause();
        setTimeout(() => {
          const now = harms.shift();
          if (now) harmed[now]++;
          if (now === "hold") held = true;
          else if (now === "cut") to.write(chunk.subarray(0, chunk.length / 2), cut);
          else if (!to.destroyed) to.write(chunk);
          from.resume();
        }, Math.random() * 30);
      });
    };
    bring(runner, server);
    bring(server, runner);
  }).listen(join(root, "line"));
  return { harmed, next: (what: "cut" | "hold") => void harms.push(what), close: () => lines.close() };
}

/** Ends as it should, or because it was killed here; anything else is a fault. */
function start(role: string, root: string, runner: string | null): ChildProcess {
  return fork(join(import.meta.dirname, "kill-process.ts"), [role], { cwd: root, env: { PATH: process.env.PATH, ROOT: root, ...(runner && { RUNNER: runner, LINE: existsSync(join(root, "line")) ? "line" : "door" }) }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
}
async function stop(process: ChildProcess, signal: "SIGKILL" | "SIGTERM") {
  if (process.exitCode !== null || process.signalCode !== null) throw new Error(`it had ended by itself: ${process.exitCode ?? process.signalCode}`);
  const ended = once(process, "exit");
  process.kill(signal);
  return (await ended) as [number | null, NodeJS.Signals | null];
}

async function run(kind: (typeof WORLDS)[number], rounds: number) {
  const apart = kind !== "one process";
  const runner = apart ? randomUUID() : null; // each world ends what carries the name of its own
  const root = world(runner);
  const line = kind === "a bad line" ? badLine(root) : null;
  const roles = apart ? ["server", "runner"] : ["both"];
  const processes = new Map(roles.map((role) => [role, start(role, root, runner)]));
  try {
    for (let round = 0; round < rounds; round++) {
      await sleep(100 + Math.random() * 1400);
      if (line && round % 4 > 0) {
        line.next(round % 4 === 1 ? "hold" : "cut");
        continue;
      }
      const victims = Math.random() < 0.2 ? roles : [roles[Math.floor(Math.random() * roles.length)]!];
      await Promise.all(victims.map((role) => stop(processes.get(role)!, "SIGKILL")));
      await sleep(Math.random() * 300);
      for (const role of victims) processes.set(role, start(role, root, runner));
    }
    // On a busy machine no turn may have come to its end by now: the tasks go on until enough agents were told that they may.
    const told = () => lines(join(root, "told")).map(Number);
    for (let i = 0; told().length <= rounds / 4; i++) {
      if (i > 300) throw new Error(`hardly any agent is told that it may end: ${told().length}\n${lines(join(root, "log")).slice(-40).join("\n")}`);
      await sleep(100);
    }
    writeFileSync(join(root, "enough"), "");
    const db = openDb(join(root, "server.db"));
    const rows = (sql: string) => db.prepare(sql).all();
    for (let i = 0; rows("select 1 from tasks where state <> 'done'").length > 0; i++) {
      if (i > 300) throw new Error(`not all tasks came to an end: ${JSON.stringify(rows("select id, state, blocked from tasks"))}\n${lines(join(root, "log")).slice(-40).join("\n")}`);
      await sleep(100);
    }
    for (const role of roles) expect(await stop(processes.get(role)!, "SIGTERM"), role).toEqual([0, null]);

    const begun = lines(join(root, "begun")).map(Number);
    expect(lines(join(root, "two")), "two at once in one checkout").toEqual([]);
    expect(begun.filter((turn, i) => begun.indexOf(turn) !== i), "begun twice").toEqual([]);
    expect(rows("select diagnostic from turns where failure ->> '$.kind' = 'killed'"), "ended by nobody known").toEqual([]);
    expect(rows("select id from turns where ended_at is null"), "never ended").toEqual([]);
    expect(rows("select id from turns where unstarted = 1").filter(({ id }) => begun.includes(id as number)), "began, and is said not to have").toEqual([]);
    expect(rows("select id from turns where exit = 'ok'").filter(({ id }) => !begun.includes(id as number)), "ended well without having begun").toEqual([]);
    expect(rows("select id from turns where ending is null").filter(({ id }) => told().includes(id as number)), "told that it may end, and nobody knows of it").toEqual([]);
    const alive = ["a", "b"].flatMap((checkout) => readdirSync(join(root, checkout))).filter((name) => name.startsWith("at-work.")).filter((name) => existsSync(`/proc/${name.slice(8)}/environ`) && readFileSync(`/proc/${name.slice(8)}/environ`, "utf8").includes(root));
    expect(alive, "still at work").toEqual([]);
    if (line && rounds >= 4) expect(Math.min(...Object.values(line.harmed)), "cut and held").toBeGreaterThan(0);
    expect(begun.length, "agents at work while processes were killed").toBeGreaterThan(rounds / 2);
    db.close();
  } finally {
    for (const process of processes.values()) process.kill("SIGKILL");
    line?.close();
  }
}

describe.skipIf(process.platform !== "linux")("killed at any moment, with real processes and agents", () => {
  for (const [i, kind] of WORLDS.entries()) {
    const rounds = Math.ceil(ROUNDS / WORLDS.length);
    it.concurrent(`${kind} (${i + 1}): no two agents in one checkout, no turn twice, and all tasks get done`, { timeout: 60_000 + rounds * 5_000 }, () => run(kind, rounds));
  }
});
