import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { serve, type Running } from "@tjorch/server";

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
  *"Answer: blue"*) tjorch turn done "painted it blue" ;;
  *"ASK"*) tjorch turn ask "Which colour?" --option red --option blue ;;
  *"children work"*) tjorch turn done "both children finished" ;;
  *"PARENT"*)
    tjorch task new "CHILD one" --agent fake
    tjorch task new "CHILD two" --agent fake
    tjorch turn wait "children work" --for-children ;;
  *"CRASH"*) tjorch turn done "said done, then crashed"; exit 7 ;;
  *) tjorch turn done "did: $TJORCH_TASK" ;;
esac
`;

let server: Running;
let home: string;
let workspace: string;

beforeAll(async () => {
  await run("npx", ["tsc", "-b"], { cwd: root });
}, 120_000);

async function start() {
  home = mkdtempSync(join(tmpdir(), "tjorch-e2e-home-"));
  workspace = mkdtempSync(join(tmpdir(), "tjorch-e2e-ws-"));
  const agent = join(home, "fake-agent.sh");
  writeFileSync(agent, AGENT);
  chmodSync(agent, 0o755);
  server = await serve({ dataDir: home, port: 0, binDir, agents: { fake: { command: agent } }, maxParallel: 3, tickMs: 25, run: { pollMs: 25, killGraceMs: 200 } });
}
afterEach(async () => {
  await server?.close();
});

const tjorch = async (...args: string[]) => (await run(join(binDir, "tjorch"), args, { cwd: workspace, env: { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "" } })).stdout;
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for: ${what}`);
}
const state = (id: number) => server.engine.getTask(id).state;

describe("tjorch end to end", () => {
  it("runs a task created from the CLI to done", async () => {
    await start();
    expect(await tjorch("task", "new", "write the changelog", "--agent", "fake")).toContain("task 1 created");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.getTask(1).result).toBe("did: 1");
    expect(await tjorch("task", "list")).toMatch(/1\s+done\s+write the changelog/);
    expect(await tjorch("task", "log", "1")).toContain("## Goal\nwrite the changelog");
  });

  it("asks the human, takes the answer and finishes", async () => {
    await start();
    await tjorch("task", "new", "ASK then paint", "--agent", "fake");
    await until(() => state(1) === "waiting", "decision");
    expect(await tjorch("task", "show", "1")).toContain("decision — Which colour? [red | blue]");
    await tjorch("task", "answer", "1", "blue");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.getTask(1).result).toBe("painted it blue");
  });

  it("reminds an agent that forgot to say what is next", async () => {
    await start();
    await tjorch("task", "new", "FORGET the protocol", "--agent", "fake");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.listTurns(1).map((t) => [t.reminder, t.disposition?.kind ?? null])).toEqual([[false, null], [true, "done"]]);
  });

  it("lets a parent create children and resumes it when they are done", async () => {
    await start();
    await tjorch("task", "new", "PARENT job", "--agent", "fake", "--workspace", workspace);
    await until(() => state(1) === "done", "parent done");
    const children = server.engine.listTasks({ parentId: 1 });
    expect(children.map((c) => c.state)).toEqual(["done", "done"]);
    expect(server.engine.getTask(1).result).toBe("both children finished");
  });

  it("hands a crashed turn to the human, who can send it back to work", async () => {
    await start();
    await tjorch("task", "new", "CRASH please", "--agent", "fake");
    await until(() => state(1) === "waiting", "handed back");
    expect(await tjorch("task", "show", "1")).toContain('the turn failed: exit code 7');
    expect(await tjorch("task", "list", "--state", "waiting")).toContain("needs you");
  });

  it("refuses API calls without the operator token and turn commands outside a turn", async () => {
    await start();
    const res = await fetch(server.url + "/api/tasks");
    expect(res.status).toBe(401);
    await expect(tjorch("turn", "done", "x")).rejects.toThrow(/only works inside a turn/);
  });
});
