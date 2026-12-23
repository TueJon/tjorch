import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher, Engine, MARKER, directoryProvider, endMarked, openDb, readEntries, type AgentConfig, type DispatcherOptions, type WorkspaceProvider } from "../src/index.js";
import { jo } from "./helpers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

let dispatchers: Dispatcher[] = [];
afterEach(async () => {
  await Promise.all(dispatchers.map((d) => d.stop()));
  dispatchers = [];
});

function setup(options: Partial<DispatcherOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "tjorch-dispatch-"));
  const engine = new Engine(openDb(join(root, "tjorch.db")), { holdSeconds: 0 });
  const ws = (name: string) => (mkdirSync(join(root, name), { recursive: true }), join(root, name));
  // The agent appends its task id to a shared file when it starts, waits for its go file, then ends through the API-less shortcut: exit 0.
  const script = join(root, "agent.sh");
  writeFileSync(script, `#!/bin/sh\necho "start $TJORCH_TASK" >> ${root}/order\nwhile [ ! -e ${root}/go-$TJORCH_TASK ] && [ ! -e ${root}/go-all ]; do sleep 0.02; done\necho "end $TJORCH_TASK" >> ${root}/order\n`);
  chmodSync(script, 0o755);
  const agents: Record<string, AgentConfig> = { a: { command: script }, b: { command: script, account: "shared" }, c: { command: script, account: "shared" } };
  const make = (extra: Partial<DispatcherOptions> = {}) => {
    const d = new Dispatcher(engine, { agents, providers: [directoryProvider({ worktreeRoot: join(root, "worktrees") })], dataDir: root, url: "http://127.0.0.1:0", tickMs: 20, killGraceMs: 100, maxParallel: 10, ...options, ...extra });
    dispatchers.push(d);
    return d;
  };
  const order = () => (existsSync(join(root, "order")) ? readFileSync(join(root, "order"), "utf8").trim().split("\n") : []);
  const go = (id: number | "all") => writeFileSync(join(root, `go-${id}`), "");
  const create = (workspace: string, extra: object = {}) => engine.createTask({ goal: "g", agent: "a", workspace: ws(workspace), ...extra }, jo);
  return { root, engine, ws, make, order, go, create };
}

describe("dispatcher", () => {
  it("runs one turn per workspace at a time and frees the slot when the turn is over", async () => {
    const { engine, make, order, go, create } = setup();
    const [one, two, other] = [create("same"), create("same"), create("other")];
    make().start();
    await until(() => order().length === 2, "two starts");
    expect(order()).toEqual([`start ${one.id}`, `start ${other.id}`]);
    await sleep(80);
    expect(engine.getTask(two.id).state).toBe("queued");
    go(one.id);
    await until(() => order().includes(`start ${two.id}`), "the second task in the same workspace");
    go("all");
  });

  it("starts urgent tasks first", async () => {
    const { make, order, go, create } = setup({ maxParallel: 1 });
    const [a, b, c] = [create("a"), create("b"), create("c", { urgent: true })];
    go("all");
    make().start();
    await until(() => [a, b, c].every((t) => order().includes(`start ${t.id}`)), "all three tasks");
    // Each task also gets its reminder turn here, because this agent never chooses a next action.
    expect([...new Set(order().filter((l) => l.startsWith("start")))]).toEqual([`start ${c.id}`, `start ${a.id}`, `start ${b.id}`]);
  });

  it("limits parallel turns per agent account and in total", async () => {
    const { engine, make, order, go, create } = setup({ limits: { accounts: { shared: 1 } }, maxParallel: 2 });
    const first = create("w1", { agent: "b" });
    const second = create("w2", { agent: "c" }); // another agent on the same account
    const free = create("w3");
    const overTotal = create("w4");
    make().start();
    await until(() => order().length === 2, "two starts");
    await sleep(80);
    expect(order()).toEqual([`start ${first.id}`, `start ${free.id}`]);
    expect([second, overTotal].map((t) => engine.getTask(t.id).state)).toEqual(["queued", "queued"]);
    go(first.id);
    await until(() => order().includes(`start ${second.id}`), "the account's next turn");
    go("all");
  });

  it("allows more turns per workspace when configured", async () => {
    const { make, order, go, create } = setup({ limits: { perWorkspace: 2 } });
    create("same"), create("same"), create("same");
    make().start();
    await until(() => order().length === 2, "two starts");
    await sleep(80);
    expect(order()).toHaveLength(2);
    go("all");
  });

  it("keeps other tasks out of a workspace in which a person holds a taken-over session", async () => {
    const { engine, make, order, go, create } = setup();
    const [mine, other] = [create("same"), create("same")];
    make().start();
    await until(() => order().length === 1, "the first turn");
    engine.noteProgress(engine.activeTurn(mine.id)!.id, { nativeId: "native-1", usage: null });
    engine.takeOver(mine.id, "now", jo);
    await until(() => engine.activeWait(mine.id)?.kind === "takeover", "the take-over");
    await sleep(100);
    expect(engine.getTask(other.id).state).toBe("queued");
    expect(order()).toEqual([`start ${mine.id}`]);
    engine.handBack(mine.id, "done by hand", jo);
    await until(() => order().includes(`start ${other.id}`), "the other task, once the workspace is free");
    go("all");
  });

  it("parks a task that cannot start and goes on with the ones behind it", async () => {
    const { engine, make, order, go, create } = setup();
    const unknownAgent = create("a", { agent: "nope" });
    const unknownProvider = create("b", { provider: "dock" });
    const badAdapter = create("c", { agent: "weird" });
    const fine = create("d");
    go("all");
    make({ agents: { a: { command: join(engine.getTask(fine.id).workspace, "../agent.sh") }, weird: { command: "x", adapter: "martian" } } }).start();
    await until(() => order().length === 2, "the good task");
    expect(engine.activeWait(unknownAgent.id)!.reason).toBe('could not start: no agent named "nope" is configured');
    expect(engine.activeWait(unknownProvider.id)!.reason).toBe('could not start: no workspace provider named "dock" is available');
    expect(engine.activeWait(badAdapter.id)!.reason).toContain('unknown adapter "martian"');
  });

  it("stops a running turn when asked and ends turns as interrupted on shutdown", async () => {
    const { engine, make, order, create } = setup();
    const [stopped, running] = [create("a"), create("b")];
    const d = make();
    d.start();
    await until(() => order().length === 2, "both starts");
    engine.stop(stopped.id, jo);
    await until(() => engine.getTask(stopped.id).state === "waiting", "the stop");
    expect(engine.listTurns(stopped.id)[0]).toMatchObject({ exit: "stopped" });
    await d.stop();
    expect(engine.listTurns(running.id)[0]).toMatchObject({ exit: "interrupted", failure: { kind: "restart", planned: true } });
    expect(d.activeTurns).toBe(0);
  });

  it("ends agents left by a crashed server before it recovers their turns", async () => {
    const { engine, make, create } = setup();
    const task = create("a");
    // What a server leaves that dies in the middle of a turn: an open turn, and an agent with its marker.
    const claim = engine.claim(task.id, { adapter: "generic", cwd: "/" })!;
    const agent = spawn("sleep", ["30"], { detached: true, stdio: "ignore", env: { [MARKER]: claim.marker } });
    await new Promise((r) => agent.once("spawn", r));
    const logs: string[] = [];
    await make({ log: (m) => logs.push(m), maxParallel: 0 }).start();
    expect(logs).toEqual(["recovered 1 interrupted turns and ended 1 leftover processes"]);
    expect(await endMarked([claim.marker])).toBe(0);
    expect(engine.listTurns(task.id)[0]).toMatchObject({ exit: "interrupted", failure: { kind: "restart", planned: false } });
  });
});

describe("workspace providers", () => {
  it("can be added after the dispatcher was made, as plugins are", async () => {
    const { engine, make, ws } = setup();
    const providers: WorkspaceProvider[] = [];
    const task = engine.createTask({ goal: "g", agent: "a", provider: "late", workspace: "x" }, jo);
    const d = make({ providers, agents: { a: { command: "true" } } });
    providers.push({ id: "late", list: async () => [], acquire: async () => ({ cwd: ws("late"), lockKey: "late" }), command: async (lease, r) => ({ command: r.command, args: r.args, cwd: lease.cwd, env: {} }), release: async () => {} });
    d.start();
    await until(() => engine.listTurns(task.id).length > 0, "the task to start with the provider that came later");
  });

  it("do not stop other tasks when they hang: the start fails after a while", async () => {
    const { engine, make, create, order, go } = setup();
    const never: WorkspaceProvider = { id: "never", list: async () => [], acquire: () => new Promise(() => {}), command: () => new Promise(() => {}), release: async () => {} };
    const [one, two] = [1, 2].map((n) => engine.createTask({ goal: "g", agent: "a", provider: "never", workspace: `w${n}` }, jo));
    const fine = create("fine");
    go("all");
    const d = make({ maxParallel: 2, providers: [never, directoryProvider({ worktreeRoot: "/unused" })], providerTimeoutMs: 80 });
    await d.start();
    await until(() => order().includes(`start ${fine.id}`), "the task behind the two that hang");
    expect(engine.activeWait(one!.id)!.reason).toBe('could not start: the workspace provider "never" (acquire) did not answer within 0.08 seconds');
    expect(engine.activeWait(two!.id)!.kind).toBe("person");
  });

  it("does not start an agent whose turn was stopped while its command was being prepared", async () => {
    const { engine, make, ws, root } = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: WorkspaceProvider = {
      id: "slow",
      list: async () => [],
      acquire: async () => ({ cwd: ws("slow"), lockKey: "slow" }),
      command: async (lease, r) => (await gate, { command: "sh", args: ["-c", `echo started > ${root}/started`], cwd: lease.cwd, env: {} }),
      release: async () => {},
    };
    const task = engine.createTask({ goal: "g", agent: "a", provider: "slow", workspace: "x" }, jo);
    make({ providers: [slow] }).start();
    await until(() => engine.activeTurn(task.id) !== null, "the claim");
    engine.stop(task.id, jo); // no process exists yet
    release();
    await until(() => engine.getTask(task.id).state === "waiting", "the turn to be settled");
    await sleep(100);
    expect(existsSync(join(root, "started"))).toBe(false);
    expect(engine.listTurns(task.id)[0]).toMatchObject({ exit: "stopped" });
  });

  it("does not take a directory for a task's worktree just because it has the right name", async () => {
    const { engine, make, root, ws } = setup();
    const repo = ws("repo");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
    const task = engine.createTask({ goal: "g", agent: "a", workspace: repo, workspaceOptions: { worktree: true } }, jo);
    mkdirSync(join(root, "worktrees", `task-${task.id}`), { recursive: true }); // left over from something else
    make().start();
    await until(() => engine.getTask(task.id).state === "waiting", "the refusal");
    expect(engine.activeWait(task.id)!.reason).toMatch(/exists but is not the worktree of this task/);
  });

  it("send headless turns through the provider's command, with its environment", async () => {
    const { engine, make, root, ws } = setup();
    const requests: unknown[] = [];
    const wrapping: WorkspaceProvider = {
      id: "wrap",
      list: async () => [],
      acquire: async (ref) => ({ cwd: ws(ref), lockKey: `wrap:${ref}` }),
      command: async (lease, request) => (requests.push(request), { command: "sh", args: ["-c", 'echo "wrapped $WRAPPED in $PWD: $0 $*"', request.command, ...request.args], cwd: lease.cwd, env: { WRAPPED: "yes" } }),
      release: async () => {},
    };
    const task = engine.createTask({ goal: "g", agent: "a", provider: "wrap", workspace: "inner" }, jo);
    make({ providers: [wrapping], agents: { a: { command: "my-agent", args: ["--flag"] } } }).start();
    await until(() => engine.listTurns(task.id)[0]?.endedAt != null, "the turn");
    const [entry] = readEntries(root, engine.listTurns(task.id)[0]!.id);
    expect(entry).toMatchObject({ text: `wrapped yes in ${join(root, "inner")}: my-agent --flag` });
    expect(requests[0]).toEqual({ agent: "generic", command: "my-agent", args: ["--flag"], mode: "headless", taskId: task.id, sessionId: 1 });
    expect(engine.getLease(task.id)).toEqual({ cwd: join(root, "inner"), lockKey: "wrap:inner" });
  });

  it("give each task its own git worktree when asked, and take it back when the task is done", async () => {
    const { engine, make, go, root, ws } = setup();
    const repo = ws("repo");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).toString();
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "file.txt"), "hello\n");
    git("add", "."), git("commit", "-q", "-m", "init");
    const [one, two] = [1, 2].map(() => engine.createTask({ goal: "g", agent: "a", workspace: repo, workspaceOptions: { worktree: true } }, jo));
    const d = make();
    d.start();
    // Both run at the same time although they share the repository: each has its own directory and lock.
    await until(() => engine.listTasks({ state: "running" }).length === 2, "both tasks running");
    const lease = engine.getLease(one!.id)!;
    expect(lease.cwd).toBe(join(root, "worktrees", `task-${one!.id}`));
    expect(readFileSync(join(lease.cwd, "file.txt"), "utf8")).toBe("hello\n");
    expect(git("branch", "--list", "tjorch/*")).toContain(`tjorch/task-${two!.id}`);
    // Finish task one cleanly: a done task gives its worktree back, the branch stays.
    const turn = engine.activeTurn(one!.id)!;
    engine.db.prepare("update turns set ending = ? where id = ?").run(JSON.stringify({ kind: "done", result: "r" }), turn.id);
    go(one!.id);
    await until(() => engine.getLease(one!.id) === null, "the release");
    expect(existsSync(lease.cwd)).toBe(false);
    expect(git("branch", "--list", "tjorch/*")).toContain(`tjorch/task-${one!.id}`);
    go("all");
  });

  it("starts a task's branch from the default branch, its parent's branch or a named base, never from what happens to be checked out", async () => {
    const { root, ws, engine } = setup();
    const repo = ws("repo");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-q", "-b", "main"), git("commit", "-q", "--allow-empty", "-m", "main work");
    git("checkout", "-q", "-b", "experiment"), git("commit", "-q", "--allow-empty", "-m", "half-done experiment");
    const provider = directoryProvider({ worktreeRoot: join(root, "worktrees") });
    const subject = (ref: string) => git("log", "-1", "--format=%s", ref);
    const create = (extra: object = {}, options: object = {}) => engine.createTask({ goal: "g", agent: "a", workspace: repo, workspaceOptions: { worktree: true, ...options }, ...extra }, jo);
    const parent = create();
    const lease = await provider.acquire(repo, parent);
    expect(subject(`tjorch/task-${parent.id}`)).toBe("main work");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "the parent's work"], { cwd: lease.cwd });
    const child = create({ parentId: parent.id });
    await provider.acquire(repo, child);
    expect(subject(`tjorch/task-${child.id}`)).toBe("the parent's work");
    const named = create({}, { base: "experiment" });
    await provider.acquire(repo, named);
    expect(subject(`tjorch/task-${named.id}`)).toBe("half-done experiment");
    await expect(provider.acquire(repo, create({}, { base: "nope" }))).rejects.toThrow(/no branch or commit "nope"/);
  });

  it("refuses a worktree outside a git repository with a reason a person can act on", async () => {
    const { engine, make, ws } = setup();
    const task = engine.createTask({ goal: "g", agent: "a", workspace: ws("plain"), workspaceOptions: { worktree: true } }, jo);
    make().start();
    await until(() => engine.getTask(task.id).state === "waiting", "the refusal");
    expect(engine.activeWait(task.id)!.reason).toMatch(/could not start: .*plain is not a git repository/);
  });

  it("lists the configured directories", async () => {
    const { ws } = setup();
    const dir = ws("listed");
    const provider = directoryProvider({ worktreeRoot: "/unused", directories: [dir, "/does/not/exist"] });
    expect(await provider.list("jo")).toEqual([{ provider: "directory", ref: dir, title: "listed", path: dir }]);
  });
});
