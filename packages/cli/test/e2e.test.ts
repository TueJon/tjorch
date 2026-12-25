import { execFile } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { serve, type Running } from "@tjorch/server";
import { directoryDocks } from "../../core/test/docks.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const binDir = join(root, "packages/cli/bin");
const run = promisify(execFile);

/**
 * A stand-in agent: a shell script that reads the brief and reports back only through the real
 * `tjorch` CLI, exactly as Claude Code or Codex would.
 */
const AGENT = `#!/bin/sh
brief=$(cat)
echo "--- brief ---"; echo "$brief"
case "$brief" in
  *"FORGET"*"ended without a next action"*) tjorch turn done "remembered on the second try" ;;
  *"FORGET"*) echo "(agent stops without saying what is next)" ;;
  *"EVIDENCE"*)
    git init -q -b main . && git config user.name t && git config user.email t@t
    printf 'a\\nb\\nc\\nd\\n' > "old name.txt"; echo one > größe.txt; git add . && git commit -qm 1
    git mv "old name.txt" new.txt; echo two > größe.txt; git commit -qam 2
    echo '{"reasoning": "smaller", "checks": [{"name": "tests", "state": "ok"}]}' > evidence.json
    tjorch turn ask "Merge?" --background "The build is smaller now." --notes n --recommend "Merge: customers get it" --option "Keep: nothing changes" --evidence evidence.json --diff HEAD~1..HEAD ;;
  *"Answer: blue"*) tjorch turn done "painted it blue" ;;
  *"ASK"*) tjorch turn ask "Which colour?" --background "The door needs paint." --notes n --recommend "red: it stands out" --option "blue: it fits the house" --details "RAL 3020 or 5002" ;;
  *"children work"*) tjorch turn done "both children finished" ;;
  *"SNOOP"*) tjorch task list; echo "list exit: $?"; tjorch task stop 1; echo "stop exit: $?"; tjorch open; echo "open exit: $?"; tjorch turn done "tried" ;;
  *"PARENT"*)
    tjorch task new "CHILD one"
    tjorch task new "CHILD two"
    tjorch turn wait "children work" --notes n --for-children ;;
  *"CRASH"*) tjorch turn done "said done, then crashed"; exit 7 ;;
  *) tjorch turn done "did: $TJORCH_TASK" ;;
esac
`;

let server: Running;
let home: string;
let directory: string;

beforeAll(async () => {
  await run("npx", ["tsc", "-b"], { cwd: root });
}, 120_000);

const PLUGIN = `
import { appendFileSync } from "node:fs";
let failedOnce = false;
export default {
  name: "recorder",
  apiVersion: 2,
  register(api) {
    api.onEvent((event) => {
      if (event.kind === "task.done" && !failedOnce) { failedOnce = true; throw new Error("flaky network"); }
      appendFileSync(api.config.file, event.id + " " + event.kind + "\\n");
      if (event.kind === "task.waiting" && event.payload.kind === "decision") {
        const decision = api.tasks.decision(api.tasks.wait(event.taskId).decisionId);
        api.as("jo").answer([{ decision: decision.id, revision: decision.revision, text: "blue" }]);
      }
    });
  },
};
`;

async function start(withPlugin = false) {
  home = mkdtempSync(join(tmpdir(), "tjorch-e2e-home-"));
  if (withPlugin) writeFileSync(join(home, "recorder.mjs"), PLUGIN);
  directory = mkdtempSync(join(tmpdir(), "tjorch-e2e-ws-"));
  const agent = join(home, "fake-agent.sh");
  writeFileSync(agent, AGENT);
  chmodSync(agent, 0o755);
  server = await serve({
    dataDir: home,
    port: 0,
    person: "jo",
    holdSeconds: 0,
    docks: directoryDocks({ first: directory }),
    binDir,
    agents: { fake: { command: agent } },
    maxParallel: 3,
    tickMs: 25,
    run: { killGraceMs: 200 },
    plugins: withPlugin ? ["./recorder.mjs"] : [],
    plugin: { recorder: { file: join(home, "events.log") } },
    pluginRetryMs: 50,
    log: () => {},
  });
}
afterEach(async () => {
  await server?.close();
});

const tjorchWith = async (env: Record<string, string>, ...args: string[]) => (await run(join(binDir, "tjorch"), args, { cwd: directory, maxBuffer: 20_000_000, env: { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "", ...env } })).stdout;
const tjorch = (...args: string[]) => tjorchWith({}, ...args);
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for: ${what}`);
}
const state = (id: number) => server.engine.getTask(id).state;

describe("tjorch end to end", () => {
  it("ends quietly when nobody reads its output any more", async () => {
    await start();
    for (let i = 0; i < 40; i++) server.engine.createTask({ goal: `task ${i}`, agent: "fake", writes: [] }, { kind: "person", id: "jo" });
    // `events --follow` would go on for ever, and what comes after the first line finds the pipe closed.
    const script = `set -o pipefail; "${join(binDir, "tjorch")}" events --follow --after 0 | head -n 1`;
    const { stdout, stderr } = await run("bash", ["-c", script], { cwd: directory, timeout: 20_000, env: { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "" } });
    expect(stdout.split("\n")).toHaveLength(2);
    expect(stderr).toBe("");
  });

  it("runs a task created from the CLI to done", async () => {
    await start();
    expect(await tjorch("task", "new", "write the changelog", "--agent", "fake")).toContain("task 1 created");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.getTask(1).result).toBe("did: 1");
    expect(await tjorch("task", "list", "--state", "done")).toMatch(/1\s+done\s+write the changelog/);
    expect(await tjorch("task", "log", "1")).toContain("## Goal\nwrite the changelog");
  });

  it("asks the person, takes the answer and finishes", async () => {
    await start();
    await tjorch("task", "new", "ASK then paint", "--agent", "fake");
    await until(() => state(1) === "waiting", "decision");
    const shown = await tjorch("task", "show", "1");
    expect(shown).toContain("Which colour?");
    expect(shown).toContain("1) red  (recommended)\n       it stands out");
    expect(shown).toContain("The door needs paint.");
    expect(shown).not.toContain("RAL 3020"); // shown only on request
    expect(await tjorch("decision", "show", "1")).toContain("RAL 3020");
    expect(shown).toContain("decision 1 (revision 1)");
    await expect(tjorch("decision", "answer", "1=blue")).rejects.toThrow(/write <decision id>@<revision>=/);
    expect(await tjorch("decision", "answer", "1@1=blue")).toContain("decision 1: answered");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.getTask(1).result).toBe("painted it blue");
  });

  it("shows what a question is based on: what the agent measured, and the changes of a git range", async () => {
    await start();
    await tjorch("task", "new", "EVIDENCE for the merge", "--agent", "fake");
    await until(() => state(1) === "waiting", "decision");
    expect(server.engine.getDecision(1).evidence).toMatchObject({
      reasoning: "smaller",
      checks: [{ name: "tests", state: "ok" }],
      files: [
        { path: "größe.txt", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-one\n+two\n" },
        { path: "new.txt", added: 4, removed: 0 },
        { path: "old name.txt", added: 0, removed: 4 },
      ],
    });
    const shown = await tjorch("decision", "show", "1");
    for (const text of ["smaller", "tests", "größe.txt"]) expect(shown).toContain(text);
    expect(await tjorch("search", "merge")).toContain("EVIDENCE for the merge");
  });

  it("reminds an agent that forgot to say what is next", async () => {
    await start();
    await tjorch("task", "new", "FORGET the protocol", "--agent", "fake");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.listTurns(1).map((t) => [t.reminder, t.ending?.kind ?? null])).toEqual([[false, null], [true, "done"]]);
  });

  it("lets a parent create children and resumes it when they are done", async () => {
    await start();
    await tjorch("task", "new", "PARENT job", "--agent", "fake");
    await until(() => state(1) === "done", "parent done");
    const children = server.engine.listTasks({ parentId: 1 });
    expect(children.map((c) => c.state)).toEqual(["done", "done"]);
    expect(server.engine.getTask(1).result).toBe("both children finished");
  });

  it("hands a crashed turn to the person, who can send it back to work", async () => {
    await start();
    await tjorch("task", "new", "CRASH please", "--agent", "fake");
    await until(() => state(1) === "waiting", "handed back");
    expect(await tjorch("task", "show", "1")).toContain('the turn failed: the agent ended with exit code 7');
    expect(await tjorch("task", "list", "--state", "waiting")).toContain("needs you");
  });

  it("manages automations from the CLI and runs one by hand", async () => {
    await start();
    expect(await tjorch("automation", "new", "nightly check", "--schedule", "0 3 * * *", "--agent", "fake")).toContain("automation 1 created");
    expect(await tjorch("automation", "list")).toMatch(/1\s+on\s+0 3 \* \* \*\s+nightly check/);
    await expect(tjorch("automation", "new", "x", "--schedule", "soon", "--agent", "fake")).rejects.toThrow(/5 fields/);
    expect(await tjorch("automation", "run", "1")).toContain("created task 1 (task)");
    await until(() => state(1) === "done", "automation task done");
    // One that a webhook starts: what the command prints is all a sender needs.
    const made = await tjorch("automation", "new", "look at the push", "--webhook", "--agent", "fake");
    const [, address, secret] = /POST (\S+)\nsecret: +(\S+)/.exec(made)!;
    const send = (token: string) => fetch(address!, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": "push-1" }, body: '{"ref":"main"}' });
    expect([(await send("guess")).status, (await send(secret!)).status, (await send(secret!)).status]).toEqual([401, 200, 200]);
    await until(() => state(2) === "done", "the task of the event");
    expect(server.engine.listTasks()).toHaveLength(2);
    expect(await tjorch("automation", "duplicate", "2")).toContain("automation 3 created, switched off: look at the push (copy)");
    expect(await tjorch("automation", "list")).toMatch(/3  off +webhook +look at the push \(copy\)\n +2  on +webhook/);
    await tjorch("automation", "remove", "2");
    expect(await tjorch("automation", "show", "2")).toMatch(/deleted on .*event:push-1|deleted on [\s\S]*task 2 \(done\)/);
  });

  it("feeds plugins every event in order, again after a failure, and lets them act", async () => {
    await start(true);
    await tjorch("task", "new", "ASK then paint", "--agent", "fake");
    await until(() => state(1) === "done", "the plugin answered and the task finished");
    // The handler failed once on task.done. Nothing else happens on the server; the retry must come by itself.
    const log = () => readFileSync(join(home, "events.log"), "utf8").trim().split("\n");
    await until(() => log().some((l) => l.endsWith("task.done")), "redelivery of the failed event");
    const lines = log();
    const ids = lines.map((l) => Number(l.split(" ")[0]));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    expect(lines.filter((l) => l.endsWith("task.done"))).toHaveLength(1);
    expect(server.engine.getTask(1).result).toBe("painted it blue");
  });

  it("gives an agent no operator rights: it can end its turn and create children, nothing else", async () => {
    await start();
    await tjorch("task", "new", "SNOOP around", "--agent", "fake");
    await until(() => state(1) === "done", "task done");
    const log = await tjorch("task", "log", "1");
    expect(log).toContain('"task list" is for a person');
    expect(log).toContain("list exit: 1");
    expect(log).toContain("stop exit: 1");
    expect(log).toContain("open exit: 1"); // the link with the operator token is not for agents
    expect(log).not.toContain(server.operatorToken);
    expect(server.engine.listTurns(1)[0]!.stopRequested).toBe(false);
    const res = await fetch(server.url + "/api/v1/turn/tasks", { method: "POST", headers: { "idempotency-key": "k", authorization: "Turn 1.guess" }, body: JSON.stringify({ task: { goal: "x" } }) });
    expect(res.status).toBe(404); // agents turn to their runner
  });

  it("shows the whole output of a turn, however long it is", async () => {
    await start();
    await tjorch("task", "new", "talk", "--agent", "fake");
    await until(() => state(1) === "done", "task done");
    const file = join(home, "turns", "1.jsonl");
    const said = readFileSync(file, "utf8").trim().split("\n").length;
    for (let i = 1; i <= 10; i++) appendFileSync(file, `${JSON.stringify({ seq: said + i, at: "2026-01-01T00:00:00Z", type: "text", text: `part ${i} ${"x".repeat(600_000)}`, stream: "stdout" })}\n`);
    expect((await tjorch("task", "log", "1")).match(/part \d+/g)).toEqual(Array.from({ length: 10 }, (_, i) => `part ${i + 1}`));
  });

  it("allows only one server per data directory", async () => {
    await start();
    await expect(serve({ dataDir: home, port: 0, agents: {} })).rejects.toThrow(/already running/);
  });

  it("refuses API calls without the operator token and turn commands outside a turn", async () => {
    await start();
    const res = await fetch(server.url + "/api/v1/tasks");
    expect(res.status).toBe(401);
    await expect(tjorch("turn", "done", "x")).rejects.toThrow(/only works inside a turn/);
    await expect(tjorchWith({ TJORCH_TASK: "1" }, "turn", "done", "x")).rejects.toThrow(/a person works with you in this session/);
  });
});
