import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountChoice, ChooseAccount } from "@tjorch/plugin-api";
import { createTask, directoryDocks, spaceAt } from "../../core/test/docks.js";
import { Accounts, Dispatcher, Engine, openDb, type AccountConfig } from "@tjorch/core";
import { Checkouts, type AgentConfig } from "../src/index.js";
import { ci, jo, kim, setup as engineSetup, usage } from "../../core/test/helpers.js";
import { dispatcherOf } from "./helpers.js";

async function until(check: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

let dispatchers: Dispatcher[] = [];
afterEach(async () => {
  await Promise.all(dispatchers.map((d) => d.stop()));
  dispatchers = [];
});

/** Agents that write down on which account they were started and then run until `go` exists. */
function setup(accounts: Record<string, AccountConfig> = {}, agents: Record<string, Partial<AgentConfig>> = {}) {
  const root = mkdtempSync(join(tmpdir(), "tjorch-accounts-"));
  const engine = new Engine(openDb(join(root, "tjorch.db")), { docks: directoryDocks(), holdSeconds: 0 });
  const script = join(root, "agent.sh");
  writeFileSync(script, `#!/bin/sh\necho "$TJORCH_TASK on $ACCOUNT" >> ${root}/order\nwhile [ ! -e ${root}/go-$TJORCH_TASK ] && [ ! -e ${root}/go ]; do sleep 0.02; done\n`, { mode: 0o755 });
  const registry = new Accounts(engine, accounts);
  const configured = Object.fromEntries(Object.entries({ a: {}, ...agents }).map(([name, config]) => [name, { command: script, ...config }]));
  const dispatcher = dispatcherOf(engine, { agents: configured, accounts: registry, dataDir: root, tickMs: 20, killGraceMs: 100, maxParallel: 10 });
  dispatchers.push(dispatcher);
  mkdirSync(join(root, "ws"));
  const create = (agent = "a") => createTask(engine, { goal: "g", agent, space: spaceAt(engine, join(root, "ws")), writes: [] }, jo);
  const order = () => (existsSync(join(root, "order")) ? readFileSync(join(root, "order"), "utf8").trim().split("\n") : []);
  return { root, engine, registry, dispatcher, create, order, go: (id?: number) => writeFileSync(join(root, id === undefined ? "go" : `go-${id}`), "") };
}

describe("accounts", () => {
  it("limit the turns that run on them at once; other accounts go on, and the task says what it waits for", async () => {
    const { engine, dispatcher, create, order, go } = setup({ shared: { parallel: 1, env: { ACCOUNT: "shared" } } }, { b: { accounts: ["shared"] }, c: { accounts: ["shared"] } });
    const [one, two, free] = [create("b"), create("c"), create("a")];
    await dispatcher.start();
    await until(() => order().length === 2, "two starts");
    expect(order().sort()).toEqual([`${one.id} on shared`, `${free.id} on`]);
    expect(engine.getTask(two.id)).toMatchObject({ state: "queued", blocked: 'the account "shared" already runs 1 turns' });
    go(one.id);
    await until(() => order().includes(`${two.id} on shared`), "the account's next turn");
  });

  it("keep a reserve of their quota for the person, and start again when the quota does", async () => {
    const { engine, registry, dispatcher, create, order } = setup({ a: { reserve: 0.2 } });
    const resetAt = new Date(Date.now() + 1500).toISOString();
    registry.note("a", { quotas: [{ window: "5h", used: 0.79, resetAt, seenAt: new Date().toISOString() }] });
    expect(registry.refusal("a", 0)).toBeNull();
    registry.note("a", { quotas: [{ window: "5h", used: 0.8, resetAt, seenAt: new Date().toISOString() }] });
    const task = create();
    await dispatcher.start();
    await until(() => engine.getTask(task.id).blocked !== null, "the reason");
    expect(engine.getTask(task.id).blocked).toBe(`80 % of the quota of the account "a" (5h) is used; the rest is kept for you, until ${resetAt}`);
    expect(order()).toEqual([]);
    await until(() => order().length === 1, "the start after the reset");
  });

  it("keep it in every window of the quota: the short one starting anew does not open the long one", () => {
    const { engine, clock } = engineSetup();
    const accounts = new Accounts(engine, { a: { reserve: 0.2 } });
    const at = (minutes: number) => new Date(clock.now().getTime() + minutes * 60_000).toISOString();
    const [short, long, started] = [at(1), at(60), at(0)];
    accounts.note("a", { quotas: [{ window: "5h", used: 0.9, resetAt: short, seenAt: started }, { window: "7d", used: 0.85, resetAt: long, seenAt: started }] });
    expect(accounts.refusal("a", 0)).toMatchObject({ until: long });
    clock.advance(2 * 60_000);
    expect(accounts.refusal("a", 0)).toMatchObject({ reason: '85 % of the quota of the account "a" (7d) is used; the rest is kept for you', until: long });
    expect(accounts.list(() => 0)[0]!.quotas).toMatchObject([{ window: "7d", used: 0.85 }]); // of the other one nothing is known any more
    // A turn that began earlier reports late what it saw before.
    accounts.note("a", { quotas: [{ window: "7d", used: 0.5, resetAt: long, seenAt: at(-10) }] });
    expect(accounts.refusal("a", 0)).not.toBeNull();
    // The other window alone says nothing about this one.
    accounts.note("a", { quotas: [{ window: "5h", used: 0.1, resetAt: at(300), seenAt: at(1) }] });
    expect(accounts.refusal("a", 0)).not.toBeNull();
    clock.advance(60 * 60_000);
    expect(accounts.refusal("a", 0)).toBeNull();
  });

  it("learn a spent quota from one turn, so that not every queued task has to find out", async () => {
    const script = join(mkdtempSync(join(tmpdir(), "tjorch-quota-")), "claude");
    const resets = Math.floor(Date.now() / 1000) + 3600;
    writeFileSync(script, `#!/bin/sh\ncat >/dev/null\necho '{"type":"system","session_id":"s"}'\necho '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":${resets}}}'\nexit 1\n`, { mode: 0o755 });
    const { engine, dispatcher, create } = setup({ claude: { parallel: 1 } }, { claude: { adapter: "claude", command: script } });
    const [one, two] = [create("claude"), create("claude")];
    await dispatcher.start();
    await until(() => engine.getTask(one.id).blocked?.includes("is used up") === true, "the first task to wait for the reset");
    await until(() => engine.getTask(two.id).blocked?.includes("is used up") === true, "the second to say why it does not start");
    expect(engine.listTurns(two.id)).toEqual([]);
  });
});

describe("a plugin that chooses accounts", () => {
  const choosing = (choose: (request: Parameters<ChooseAccount>[0]) => AccountChoice | null, accounts: Record<string, AccountConfig> = {}) => {
    const s = setup(accounts);
    const requests: Array<Parameters<ChooseAccount>[0]> = [];
    s.registry.register((request) => (requests.push(request), choose(request)));
    return { ...s, requests };
  };

  it("names the account and its environment; null leaves it to the configuration", async () => {
    const { dispatcher, create, order, requests } = choosing(({ task }) => (task.id === 1 ? { account: "second", env: { ACCOUNT: "second" } } : null), { a: { env: { ACCOUNT: "configured" } }, second: { parallel: 3 } });
    create(), create();
    await dispatcher.start();
    await until(() => order().length === 2, "both starts");
    expect(order().sort()).toEqual(["1 on second", "2 on configured"]);
    expect(requests[0]).toMatchObject({ adapter: "generic", candidates: ["a"], session: null, accounts: [{ name: "a" }, { name: "second", parallel: 3, quotas: [] }] });
  });

  it("can refuse with a reason and a time, and is not asked again before", async () => {
    const until2 = new Date(Date.now() + 400).toISOString();
    const { engine, dispatcher, create, order, requests } = choosing(({ task }) => (task.id === 1 && Date.now() < Date.parse(until2) ? { refuse: "jo needs the account now", until: until2 } : null));
    create(), create();
    await dispatcher.start();
    await until(() => order().length === 1, "the other task");
    expect(order()).toEqual(["2 on"]);
    expect(engine.getTask(1).blocked).toBe(`jo needs the account now, until ${until2}`);
    expect(requests.filter((r) => r.task.id === 1)).toHaveLength(1);
    await until(() => order().length === 2, "the start after that time");
  });

  it("that fails hands the task to a person", async () => {
    const { engine, dispatcher, create } = choosing(() => {
      throw new Error("no accounts file");
    });
    const task = create();
    await dispatcher.start();
    await until(() => engine.getTask(task.id).state === "waiting", "the failure");
    expect(engine.activeWait(task.id)!.reason).toBe("could not start: no accounts file");
  });
});

describe("sessions, accounts and models", () => {
  it("a session is continued only on the account and with the model it began with", () => {
    const { engine, create, turn } = engineSetup();
    const next = (id: number, account: string, model: string | null) => engine.claim(id, { adapter: "fake", account, model, cwd: "/" })!;
    const waiting = () => {
      const task = create("g", { writes: [] });
      turn(task.id, { kind: "stuck", reason: "r" }, { exit: "ok", usage: usage(100) });
      engine.resume(task.id, jo);
      return task.id;
    };
    expect(next(waiting(), "acc", null).turn).toMatchObject({ mode: "resume", account: "acc", model: null });
    expect(next(waiting(), "other", null).turn.mode).toBe("fresh");
    expect(next(waiting(), "acc", "small").turn).toMatchObject({ mode: "fresh", model: "small" });
  });
});

describe("restart and another agent or model", () => {
  it("begins again with an empty context and the notes, whatever the task was doing", () => {
    const { engine, create, claim, turn } = engineSetup();
    const task = create();
    const running = claim(task.id);
    engine.checkpoint(running.turn.id, running.token, "half of it is done");
    engine.restart(task.id, jo);
    expect(engine.getTurn(running.turn.id).stopRequested).toBe(true);
    expect(engine.endTurn(running.turn.id, { exit: "stopped" }).state).toBe("queued"); // nobody has to resume it
    expect(claim(task.id).turn.mode).toBe("fresh");
    const asked = create("asked", { directory: "b" });
    turn(asked.id, { kind: "ask", decision: { title: "?", background: "Why now." } }, { exit: "ok", usage: usage(100) });
    engine.restart(asked.id, jo);
    expect(engine.getDecision(1).state).toBe("withdrawn");
    expect(claim(asked.id).turn.mode).toBe("fresh"); // although the session was warm and small
    expect(claim(create("other", { directory: "c" }).id).turn.mode).toBe("fresh");
  });

  it("the task keeps its model with its agent, and a child gets both from its parent", () => {
    const { engine, create, claim } = engineSetup();
    const task = create("t", { model: "small" });
    const c = claim(task.id);
    expect(engine.createChildTask(c.turn.id, c.token, { goal: "part" }).model).toBe("small");
    expect(engine.createChildTask(c.turn.id, c.token, { goal: "part", agent: "codex" }).model).toBeNull();
    expect(engine.assign(task.id, { model: "large" }, jo)).toMatchObject({ agent: "fake", model: "large" });
    expect(engine.assign(task.id, { agent: "codex" }, jo)).toMatchObject({ agent: "codex", model: null });
  });
});

describe("pause", () => {
  it("lets nothing start, with a reason and an owner; running turns go on", async () => {
    const { engine, dispatcher, create, order } = setup();
    const running = create();
    await dispatcher.start();
    await until(() => order().length === 1, "the first turn");
    engine.pause("deploying the server", ci);
    expect(() => engine.pause("me too", jo)).toThrow(/service ci has already paused everything: deploying the server/);
    create();
    await new Promise((r) => setTimeout(r, 100));
    expect(order()).toHaveLength(1);
    expect(engine.getTask(running.id).state).toBe("running");
    expect(() => engine.unpause(jo)).toThrow(/name them to lift it all the same/);
    engine.unpause(jo, "ci");
    expect(engine.getPause()).toBeNull();
    await until(() => order().length === 2, "the start after the pause");
    engine.pause("lunch", kim);
    engine.unpause(kim);
    expect(engine.getPause()).toBeNull();
  });
});
