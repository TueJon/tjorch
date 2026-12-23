import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentdock } from "@tjorch/agentdock";
import { person, type EndTurn, type Task } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";
import { restoreEnvironment } from "./environment.js";

const jo = person("jo");
let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  restoreEnvironment();
});
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8", stdio: "pipe" }).trim();

/** A server with real git and one repository, whose directory is the dock and has a space in its name. The agent runs the lines of `do`, where it is. */
async function machine(kind: "stub" | "agentdock", linked = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tjorch worktrees-")));
  const repo = join(root, "the shop");
  mkdirSync(repo), git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "t"), git(repo, "config", "user.email", "t@example.com");
  const dock = linked ? join(root, "link") : repo;
  if (linked) symlinkSync(repo, dock);
  const registry = join(root, "registry.json");
  const real = agentdock({ registry });
  Object.assign(process.env, { AGENTDOCK_REGISTRY: registry, AGENTDOCK_STATE_DIR: join(root, "state") });
  if (kind === "agentdock") {
    const run = (...args: string[]) => execFileSync("python3", ["-B", join(real.binDir, "dock"), ...args], { stdio: "pipe" });
    run("init", "--id", "shop", "--title", "The shop", "--dir", dock), run("link", "shop", dock, "--attach", "full");
  }
  writeFileSync(join(repo, "file.txt"), "hello\n"), git(repo, "add", "."), git(repo, "commit", "-q", "-m", "main work");
  const agent = join(root, "agent.sh");
  writeFileSync(join(root, "do"), "");
  writeFileSync(agent, `#!/bin/sh\nset -e\npwd >> '${root}/seen'\n. '${root}/do'\ntouch "${root}/turn-$TJORCH_TURN"\nwhile [ ! -e "${root}/end-$TJORCH_TURN" ]; do sleep 0.02; done\n`), chmodSync(agent, 0o755);
  mkdirSync(join(root, "data"));
  // Without docks of its own a server takes agentdock, which finds its registry by the environment.
  const docks = kind === "stub" ? directoryDocks({ first: dock, open: async (directory: string) => ({ directory }) }) : undefined;
  server = await serve({ dataDir: join(root, "data"), port: 0, person: "jo", docks, agents: { a: { command: agent } }, passEnv: ["AGENTDOCK_*"], tickMs: 20, holdSeconds: 0, log: () => {} });
  const { engine } = server;
  const until = async (check: () => boolean, what: string) => {
    for (const end = Date.now() + 15_000; !check(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${engine.activeWait(1)?.reason}`);
  };
  return {
    root, repo, engine, until,
    create: () => engine.createTask({ goal: "g", agent: "a", space: "jo", writes: [{ directory: ".", worktree: true }] }, jo),
    agentDoes: (lines: string) => writeFileSync(join(root, "do"), lines),
    /** Lets the running turn of a task end, once its agent has done its work. `next` is for the agent of the turn after it, which may begin at that very moment. */
    async end(task: Task, how: EndTurn, next?: string) {
      await until(() => existsSync(join(root, `turn-${engine.activeTurn(task.id)?.id}`)), "the agent");
      if (next !== undefined) writeFileSync(join(root, "do"), next);
      const { id } = engine.activeTurn(task.id)!;
      engine.run("update turns set ending = ? where id = ?", JSON.stringify(how), id);
      appendFileSync(join(root, `end-${id}`), "");
      await until(() => engine.getTurn(id).endedAt !== null, "the end of the turn");
    },
    /** Where the agents of all turns were started. */
    seen: () => readFileSync(join(root, "seen"), "utf8").trim().split("\n"),
  };
}

describe.each(["stub", "agentdock"] as const)("a task with a worktree of its own (docks: %s)", (kind) => {
  it("starts there and nowhere else, turn after turn, whatever its agent does with branches, and again when it is reopened", async () => {
    const { root, repo, engine, until, create, agentDoes, end, seen } = await machine(kind);
    agentDoes("git checkout -q -b feature/login; echo one > one.txt; git add .; git commit -qm one");
    const task = create();
    const path = join(root, "data/worktrees", `task-${task.id}`, "the shop");
    await end(task, { kind: "fresh" }, "git checkout -q --detach; echo two > two.txt; git add .; git commit -qm two");
    await end(task, { kind: "done", result: "r" });
    await until(() => !existsSync(path), "the end of the worktree");
    expect(git(repo, "log", "--format=%s", "tjorch/task-1-2").split("\n")).toEqual(["two", "one", "main work"]);
    agentDoes("cat one.txt two.txt > both.txt");
    engine.reopen(task.id, "one more thing", jo);
    await end(task, { kind: "done", result: "r" });
    expect(readFileSync(join(path, "both.txt"), "utf8")).toBe("one\ntwo\n");
    expect(seen()).toEqual([path, path, path]);
    expect([git(repo, "status", "--porcelain"), git(repo, "branch", "--show-current")]).toEqual(["", "main"]); // nobody was in the shared checkout
  }, 30_000);

  it("starts there as well when the dock is a link to the repository", async () => {
    const { root, create, end, seen } = await machine(kind, true);
    const task = create();
    await end(task, { kind: "done", result: "r" });
    expect(seen()).toEqual([join(root, "data/worktrees", `task-${task.id}`, "the shop")]);
  }, 30_000);
});
