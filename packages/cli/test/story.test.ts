// One pull request repair from start to done, driven by a stand-in agent that talks to tjorch only
// through the real `tjorch` CLI, against a real server process.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { TjorchClient, type TerminalServerMessage } from "@tjorch/client";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const bin = join(root, "packages/cli/bin/tjorch");
const run = promisify(execFile);

beforeAll(async () => {
  await run("npx", ["tsc", "-b"], { cwd: root });
}, 120_000);

/**
 * The stand-in agent. It speaks Claude Code's output format, so it has a session that can be
 * resumed and taken over, and it decides what to do from its brief alone.
 */
const AGENT = `#!/bin/sh
say() { printf '{"type":"assistant","message":{"content":[{"type":"text","text":"%s"}]}}\\n' "$1"; }
case " $* " in
  *" -p "*) ;;
  *) echo "interactive session: $*"; while read -r line; do [ "$line" = exit ] && exit 0; echo "typed: $line"; done; exit 0 ;;
esac
brief=$(cat)
printf '{"type":"system","subtype":"init","session_id":"sess-%s"}\\n' "$TJORCH_TASK"
case "$brief" in
  *"handed it back with this note"*) say "back in charge"; tjorch turn done "merged PR 12 after the manual rebase" ;;
  *"Answer: Merge"*|*"previous turn was interrupted"*) say "merging"; echo $$ >> merging.pids; while :; do sleep 0.05; done ;;
  *"The check ci:run is true"*) tjorch turn ask "CI is green. Merge PR 12?" --background "The login test failed on main. The fix is ready." --notes n --recommend "Merge: PR 12 lands on main" --option "Hold: main stays red" ;;
  *"QUICK QUESTION"*"Answer:"*) tjorch turn done "noted" ;;
  *"QUICK QUESTION"*) tjorch turn ask "Keep the old name?" --background "The product has a new name." --notes n --recommend "Keep: nothing changes" --option "Rename: links change" ;;
  *) tjorch turn checkpoint "fix pushed to PR 12"; tjorch turn wait "CI of PR 12" --check ci:run --arg pr=12 --until +1h ;;
esac
`;

/** A plugin with one check: `ci:run` is true once the file `ci-<pr>` exists in its directory. */
const PLUGIN = `
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
export default {
  name: "ci",
  apiVersion: 2,
  register(api) {
    api.checks.register("run", {
      spaces: "*",
      intervalSeconds: 0.2,
      async poll(args) {
        appendFileSync(join(api.config.dir, "polls"), "x");
        const file = join(api.config.dir, "ci-" + args.pr);
        return existsSync(file) ? { done: true, evidence: { conclusion: readFileSync(file, "utf8").trim(), pr: args.pr } } : { done: false, evidence: { state: "pending" } };
      },
    });
  },
};
`;

let child: ChildProcess | undefined;
let sockets: WebSocket[] = [];
afterEach(async () => {
  sockets.forEach((s) => s.close());
  sockets = [];
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await new Promise((r) => child!.once("exit", r));
  }
});

async function until<T>(check: () => T | Promise<T>, what: string, ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), "tjorch-story-home-"));
  const directory = mkdtempSync(join(tmpdir(), "tjorch-story-ws-"));
  writeFileSync(join(home, "fake-claude"), AGENT);
  chmodSync(join(home, "fake-claude"), 0o755);
  writeFileSync(join(home, "ci.mjs"), PLUGIN);
  writeFileSync(
    join(home, "config.toml"),
    `port = 0\nperson = "jo"\nholdSeconds = 0\nmaxParallel = 3\ndefaultAgent = "fake"\nplugins = ["./ci.mjs"]\n[agents.fake]\nadapter = "claude"\ncommand = "${join(home, "fake-claude")}"\n[plugin.ci]\ndir = "${home}"\n`,
  );
  const env = { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "", TJORCH_TURN: "", TJORCH_TOKEN: "", AGENTDOCK_REGISTRY: join(home, "docks.json") };
  const tjorch = async (...args: string[]) => (await run(bin, args, { cwd: directory, env })).stdout;
  /** Starts `tjorch serve` as its own process and waits until it answers. */
  const serve = async () => {
    child = spawn(bin, ["serve"], { env, stdio: "ignore" });
    await until(async () => existsSync(join(home, "url")) && (await api().status().then(() => true, () => false)), "the server");
  };
  const api = () => new TjorchClient({ url: readFileSync(join(home, "url"), "utf8").trim(), token: readFileSync(join(home, "operator-token"), "utf8").trim() });
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  // The agent starts in the first dock, which the server made by itself.
  const pids = join(home, "dock/merging.pids");
  const mergingPids = () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : []);
  return { home, directory, tjorch, serve, api, alive, mergingPids };
}

async function story(killServerInTheMiddle: boolean) {
  const s = setup();
  await s.serve();
  const api = s.api();

  // 1. A task starts, saves a checkpoint and waits on a check.
  expect(await s.tjorch("task", "new", "Repair PR 12: the login test fails on main")).toContain("task 1 created");
  const waiting = await until(async () => (await api.task(1)).wait, "the wait on CI");
  expect(waiting).toMatchObject({ kind: "check", check: { name: "ci:run", args: { pr: 12 } }, reason: "CI of PR 12" });
  expect((await api.task(1)).task.notes).toBe("fix pushed to PR 12");
  expect(await s.tjorch("waits")).toMatch(/task 1: the check ci:run \(pr=12\), at the latest until .* \(since /);

  // 2. The server checks the condition. No agent runs while it is false.
  await until(() => existsSync(join(s.home, "polls")) && readFileSync(join(s.home, "polls"), "utf8").length >= 3, "three polls of the check");
  expect((await api.task(1)).turns.items).toHaveLength(1);
  expect((await api.task(1)).wait!.evidence).toMatchObject({ done: false, evidence: { state: "pending" } });
  writeFileSync(join(s.home, "ci-12"), "success\n");

  // 3. Woken with the evidence, the agent asks. Two other tasks ask too; all three are answered in one batch.
  await s.tjorch("task", "new", "QUICK QUESTION one", "--read-only");
  await s.tjorch("task", "new", "QUICK QUESTION two", "--read-only");
  await until(async () => (await api.decisions()).items.length === 3, "three open decisions");
  const listed = await s.tjorch("decision", "list");
  expect(listed).toContain("CI is green. Merge PR 12?");
  expect(listed).toContain("PR 12 lands on main");
  expect(listed).toContain("1) Merge  (recommended)");
  const { items: decisions } = await api.decisions();
  const idOf = (taskId: number) => decisions.find((d) => d.task.id === taskId)!.id;
  const answered = await s.tjorch("decision", "answer", `${idOf(1)}@1=Merge`, `${idOf(2)}@1=Keep`, `${idOf(3)}@1=call it v2`);
  expect(answered.trim().split("\n")).toEqual([`decision ${idOf(1)}: answered`, `decision ${idOf(2)}: answered`, `decision ${idOf(3)}: answered`]);
  await until(async () => (await api.task(2)).task.state === "done" && (await api.task(3)).task.state === "done", "the two small tasks");

  // 4. The task continues with the answer and the check's evidence in its history.
  await until(() => s.mergingPids().length === 1, "the agent to continue");
  const turns = (await api.task(1)).turns;
  expect(turns.items.map((t) => t.ending?.kind ?? null)).toEqual([null, "ask", "wait"]);

  if (killServerInTheMiddle) {
    // The server dies without a chance to clean up. Its agent keeps running, for now.
    const [agentPid] = s.mergingPids();
    child!.kill("SIGKILL");
    await new Promise((r) => child!.once("exit", r));
    expect(s.alive(agentPid!)).toBe(true);
    await s.serve();
    // The new server ends the leftover agent, closes its turn as interrupted and continues the task by itself, once.
    await until(() => !s.alive(agentPid!), "the leftover agent to be ended");
    await until(() => s.mergingPids().length === 2, "the task to continue after the restart");
    const after = (await s.api().task(1)).turns.items;
    expect(after[1]).toMatchObject({ exit: "interrupted", failure: { kind: "restart", planned: false }, autoResumed: true });
    expect(after[0]).toMatchObject({ mode: "resume", exit: null });
  }
  const live = s.api();

  // 5. A person takes over now: the turn stops, and the agent's own session opens in a terminal on the server.
  expect(await s.tjorch("session", "takeover", "1", "--now")).toMatch(/take-over|taken over/);
  await until(async () => (await live.task(1)).wait?.kind === "takeover", "the take-over");
  await until(() => s.mergingPids().every((pid) => !s.alive(pid)), "the agent to be stopped");
  const session = (await live.task(1)).session!;
  expect(session).toMatchObject({ heldBy: "jo", nativeId: "sess-1" });
  const { url, protocols } = live.terminal(session.id);
  const socket = new WebSocket(url, protocols);
  sockets.push(socket);
  let screen = "";
  socket.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data)) as TerminalServerMessage;
    screen += m.type === "hello" ? m.replay : m.type === "output" ? m.data : "";
  });
  await until(() => screen.includes("interactive session: --resume sess-1"), "the CLI in the terminal");
  socket.send(JSON.stringify({ type: "input", data: "git rebase main\n" }));
  await until(() => screen.includes("typed: git rebase main"), "typing in the terminal");
  socket.close(); // closing the window hands nothing back
  await new Promise((r) => setTimeout(r, 300));
  expect((await live.task(1)).wait?.kind).toBe("takeover");

  // 6. Handed back with a note, the agent finishes in the same session.
  expect(await s.tjorch("session", "handback", "1", "Rebased onto main by hand, conflicts solved. Merge it.")).toContain("handed back");
  await until(async () => (await live.task(1)).task.state === "done", "the task to finish");
  const done = await live.task(1);
  expect(done.task.result).toBe("merged PR 12 after the manual rebase");
  expect(done.turns.items[0]).toMatchObject({ mode: "resume", sessionId: session.id, exit: "ok", ending: { kind: "done" } });
  expect(await s.tjorch("task", "list", "--state", "done")).toMatch(/1\s+done\s+Repair PR 12/);
  expect((await live.waits()).items).toEqual([]);
}

describe("one repair, end to end", () => {
  it("start, checkpoint, wait on a check without an agent, ask, batch answer, continue, take over, hand back, finish", () => story(false), 120_000);
  it("the same with the server killed in the middle", () => story(true), 120_000);
});
