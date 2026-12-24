// Agents with several logins, played by programs that behave like Codex and Claude Code. No real one is started.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTask, directoryDocks, spaceAt } from "../../core/test/docks.js";
import { Accounts, Dispatcher, Engine, Inquiries, openDb, type AccountConfig } from "@tjorch/core";
import { Checkouts, type AgentConfig, type Login } from "../src/index.js";
import { endWith, jo, setup as engineSetup } from "../../core/test/helpers.js";
import { dispatcherOf } from "./helpers.js";

/**
 * Both read `limits.json` in the home of their login: `used` in percent, `resets` in seconds since 1970, `balance`,
 * `unlimited`, `refused` for a login that does not work. A turn says what it reads there and runs until `go-<task>` exists or its quota is used up. A session
 * can only be continued from a home that has it.
 */
const PROGRAM = String.raw`
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const root = __dirname, args = process.argv.slice(2), codex = __filename.endsWith("codex.cjs");
const home = process.env[codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
const read = () => { try { return JSON.parse(readFileSync(join(home, "limits.json"), "utf8")); } catch { return {}; } };
const log = (file, value) => appendFileSync(join(root, file), JSON.stringify(value) + "\n");
const say = (value) => console.log(JSON.stringify(value));
if (args[0] === "app-server") {
  log("asked", { home });
  let ready = false;
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line), l = read();
    if (method === "initialize") say({ id, result: {} });
    if (method === "initialized") ready = true;
    if (method !== "account/rateLimits/read" || l.silent) return;
    if (!ready || l.away) return say({ id, error: { message: "not logged in" } });
    say({ id, result: { rateLimits: { limitId: "codex", primary: { usedPercent: l.used, windowDurationMins: 300, resetsAt: l.resets }, secondary: null, credits: { hasCredits: (l.balance ?? 0) > 0, unlimited: !!l.unlimited, balance: String(l.balance ?? 0) } } } });
  });
} else {
  const resume = codex ? (args[1] === "resume" ? args.at(-2) : null) : args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
  const now = new Date(), id = resume ?? now.getTime().toString(16).padStart(12, "0").replace(/^(.{8})/, "$1-") + "-7000-8000-" + String(process.pid).padStart(12, "0");
  const began = new Date(parseInt(id.replaceAll("-", "").slice(0, 12), 16)), two = (n) => String(n).padStart(2, "0");
  const dir = codex ? join(home, "sessions", String(began.getFullYear()), two(began.getMonth() + 1), two(began.getDate())) : join(home, "projects");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, codex ? "rollout-" + id + ".jsonl" : id + ".jsonl");
  if (resume && !existsSync(file)) { console.error("no such session"); process.exit(1); }
  if (!resume) writeFileSync(file, "");
  const { TJORCH_TASK: task, TJORCH_TURN: turn, TJORCH_TOKEN: token } = process.env;
  log("turns.log", { task: Number(task), turn: Number(turn), token, home: home.split("/").at(-1), resume: resume !== null, brief: readFileSync(0, "utf8") });
  say(codex ? { type: "thread.started", thread_id: id } : { type: "system", subtype: "init", session_id: id });
  let last = "";
  const tokens = { input_tokens: 100, output_tokens: 10 };
  const tick = () => {
    const l = read(), over = l.used >= 100 && !(l.balance > 0) && !l.unlimited, text = JSON.stringify(l);
    if (text !== last && l.used !== undefined) {
      if (codex) appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), payload: { type: "token_count", info: { total_token_usage: tokens, last_token_usage: tokens }, rate_limits: { limit_id: "codex", primary: { used_percent: l.used, window_minutes: 300, resets_at: l.resets }, credits: { has_credits: (l.balance ?? 0) > 0, unlimited: !!l.unlimited, balance: String(l.balance ?? 0) } } } }) + "\n");
      else say({ type: "rate_limit_event", rate_limit_info: { status: over ? "rejected" : "allowed", rateLimitType: "five_hour", resetsAt: l.resets, unifiedWindows: { five_hour: { utilization: l.used / 100, resetsAt: l.resets } } } });
    }
    last = text;
    if (l.refused) {
      say(codex ? { type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: token revoked" } } : { type: "result", is_error: true, api_error_status: 401, result: "token revoked" });
      process.exitCode = 1;
    } else if (over) {
      if (codex) (say({ type: "error", message: "You've hit your usage limit." }), say({ type: "turn.failed", error: { message: "You've hit your usage limit." } }));
      else say({ type: "result", is_error: true, api_error_status: 429, result: "limit" });
      process.exitCode = 1;
    } else if (existsSync(join(root, "go-" + task))) say(codex ? { type: "turn.completed", usage: tokens } : (say({ type: "assistant", message: { id: "m", usage: tokens, content: [] } }), { type: "result", is_error: false, usage: tokens }));
    else setTimeout(tick, 20);
  };
  tick();
}
`;

type Limits = { used?: number; resets?: number; balance?: number; unlimited?: boolean; silent?: boolean; away?: boolean; refused?: boolean };
interface TurnSeen {
  task: number;
  turn: number;
  token: string;
  home: string;
  resume: boolean;
  brief: string;
}

const closing: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closing.splice(0).map((close) => close()))));

async function until<T>(look: () => T | undefined | null | false, what: string): Promise<T> {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 15))) {
    const found = look();
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** An agent "x" with the logins "one" and "two". */
function setup(adapter: "codex" | "claude", { limits = {}, accounts = {}, agent = {}, programTimeoutMs }: { limits?: Record<string, Limits>; accounts?: Record<string, AccountConfig & Login>; agent?: Partial<AgentConfig>; programTimeoutMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tjorch-several-"));
  const program = join(root, `${adapter}.cjs`);
  writeFileSync(program, `#!${process.execPath}\n${PROGRAM}`, { mode: 0o755 });
  const variable = adapter === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  /** A quota that starts anew in an hour, unless said otherwise. */
  const set = (account: string, l: Limits) => writeFileSync(join(root, account, "limits.json"), JSON.stringify({ resets: hour(), ...l }));
  const clock = { ahead: 0 };
  const hour = (n = 1) => Math.floor((Date.now() + clock.ahead) / 1000) + n * 3600;
  for (const name of ["one", "two"]) {
    mkdirSync(join(root, name));
    if (limits[name]) set(name, limits[name]);
  }
  mkdirSync(join(root, "ws"));
  const config = Object.fromEntries(["one", "two"].map((name) => [name, { ...accounts[name], env: { [variable]: join(root, name) } }]));
  // Refreshed often, so that what the session file says is seen within the test.
  const agents: Record<string, AgentConfig> = { x: { adapter, command: program, accounts: ["one", "two"], silenceWarnMinutes: 0.004, ...agent } };
  /** A server; a second one is the first after a restart. */
  const server = () => {
    const engine = new Engine(openDb(join(root, "tjorch.db")), { holdSeconds: 0, defaultAgent: "x", now: () => new Date(Date.now() + clock.ahead) });
    const registry = new Accounts(engine, config);
    const dispatcher = dispatcherOf(engine, { agents, docks: directoryDocks(), accounts: registry, logins: config, dataDir: root, tickMs: 20, killGraceMs: 200, maxParallel: 10, programTimeoutMs });
    closing.push(() => dispatcher.stop());
    return { engine, registry, dispatcher };
  };
  const first = server();
  const lines = <T>(file: string): T[] => (existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as T) : []); // without a line that is still being written
  const turns = () => lines<TurnSeen>("turns.log");
  const started = (n: number) => until(() => turns()[n - 1], `turn ${n}`);
  const create = (engine = first.engine) => createTask(engine, { goal: "the goal", agent: "x", space: spaceAt(engine, join(root, "ws")), writes: [] }, jo);
  /** Lets the running turn of a task end, stuck, and a person send it on. */
  const again = async ({ task, turn, token }: TurnSeen, engine = first.engine) => {
    endWith(engine, turn, { kind: "stuck", reason: "look", notes: "half of it" });
    writeFileSync(join(root, `go-${task}`), "");
    await until(() => engine.getTask(task).state === "waiting", "the end of the turn");
    return () => engine.resume(task, jo);
  };
  const blocked = (id: number, engine = first.engine) => until(() => engine.getTask(id).state === "queued" && engine.getTask(id).blocked, "the reason why it does not start");
  return { ...first, root, agents, config, server, clock, hour, set, turns, started, create, again, blocked, lines };
}

describe.each(["codex", "claude"] as const)("two accounts of %s", (adapter) => {
  it("get turns by what is used of their quota, and a task stays on the account of its session", async () => {
    const { engine, dispatcher, registry, set, turns, started, create, again, hour } = setup(adapter, { limits: { one: { used: 60 }, two: { used: 20 } } });
    const seenAt = new Date().toISOString();
    for (const [name, used] of [["one", 0.6], ["two", 0.2]] as const) registry.note(name, { quotas: [{ window: adapter === "codex" ? "5h" : "five_hour", used, resetAt: new Date(hour() * 1000).toISOString(), seenAt }] });
    create();
    await dispatcher.start();
    const turn = await started(1);
    expect(turn).toMatchObject({ home: "two", resume: false });
    set("two", { used: 90 });
    await until(() => registry.quotas([], () => 0).accounts.find((a) => a.account === "two")!.used === 0.9, "what the turn says");
    (await again(turn))();
    expect(await started(2)).toMatchObject({ home: "two", resume: true }); // although the other has more left
    expect(engine.getTurn(2)).toMatchObject({ account: "two", mode: "resume" });
    // The first task may have had its reminder turn by then.
    const { id } = create();
    expect(await until(() => turns().find((t) => t.task === id), "the turn of the other task")).toMatchObject({ home: "one" });
  });

  it("run as many turns as each may; the next task waits for one of them", async () => {
    const { dispatcher, turns, started, create, blocked, root } = setup(adapter, { accounts: { one: { parallel: 1 }, two: { parallel: 1 } } });
    const tasks = [create(), create(), create()];
    await dispatcher.start();
    await started(2);
    expect(turns().map((t) => t.home).sort()).toEqual(["one", "two"]);
    expect(await blocked(tasks[2]!.id)).toBe('no account of the agent "x" can start a turn: the account "one" already runs 1 turns; the account "two" already runs 1 turns');
    writeFileSync(join(root, "go-1"), "");
    expect(await started(3)).toMatchObject({ home: turns().find((t) => t.task === 1)!.home });
  });

  it("follow each other when a quota is used up in the middle of a turn; the new agent knows why", async () => {
    const { engine, dispatcher, set, started, create } = setup(adapter, { limits: { one: { used: 10 }, two: { used: 10 } } });
    const task = create();
    await dispatcher.start();
    const first = await started(1);
    engine.checkpoint(first.turn, "half of it is done");
    set("one", { used: 100 });
    const second = await started(2);
    expect(second).toMatchObject({ home: "two", resume: false });
    for (const part of ["## Goal\nthe goal", "the account's quota is used up. Check what it left behind", "half of it is done"]) expect(second.brief).toContain(part);
    expect(engine.getTurn(first.turn)).toMatchObject({ exit: "failed", failure: { kind: "quota" }, autoResumed: true });
    expect(engine.getTask(task.id).state).toBe("running");
    expect(engine.all("select * from waits")).toEqual([]); // nobody was asked, and nothing was waited for
  });

  it("continue each other's sessions if they share them", async () => {
    const { engine, registry, dispatcher, set, started, create, root, again } = setup(adapter, { limits: { one: { used: 10 }, two: { used: 30 } }, agent: { sharedSessions: true } });
    const place = adapter === "codex" ? "sessions" : "projects";
    mkdirSync(join(root, "one", place));
    symlinkSync(join(root, "one", place), join(root, "two", place));
    create();
    await dispatcher.start();
    const first = await started(1);
    await until(() => engine.currentSession(1)?.nativeId, "the session");
    set("one", { used: 100 });
    const second = await started(2);
    expect(second).toMatchObject({ home: "two", resume: true });
    expect(second.brief).not.toContain("## Goal"); // it has that in its context
    expect(engine.getTurn(second.turn).sessionId).toBe(engine.getTurn(first.turn).sessionId);
    // What the session says about the account before is not taken for this one's.
    const of = (name: string) => registry.quotas([], () => 0).accounts.find((a) => a.account === name)!;
    await until(() => of("two").used !== null, "what the second turn says");
    expect([of("one").used, of("two").used, of("two").heldUntil]).toEqual([1, 0.3, null]);
    set("one", { used: 0 });
    (await again(second))();
    expect(await started(3)).toMatchObject({ home: "two", resume: true }); // it is the account of the session now
  });

  it("that are both used up let the task wait, over a restart, and start by themselves", async () => {
    const { engine, dispatcher, set, started, create, blocked, clock, hour, server, turns } = setup(adapter, { limits: { one: { used: 10 }, two: { used: 20 } } });
    const task = create();
    await dispatcher.start();
    await started(1);
    set("one", { used: 100, resets: hour(3) });
    await started(2);
    set("two", { used: 100, resets: hour(2) });
    const earliest = new Date(hour(2) * 1000).toISOString().slice(0, 16);
    const window = adapter === "codex" ? "5h" : "five_hour";
    const reason = `no account of the agent "x" can start a turn: the quota of the account "one" (${window}) is used up; the quota of the account "two" (${window}) is used up, until ${earliest}`;
    expect((await blocked(task.id)).slice(0, reason.length)).toBe(reason);
    expect(engine.activeWait(task.id)).toBeNull();
    await dispatcher.stop();

    const next = server();
    await next.dispatcher.start();
    await new Promise((r) => setTimeout(r, 200));
    expect(turns()).toHaveLength(2);
    expect(next.registry.quotas([{ name: "x", accounts: ["one", "two"] }], () => 0).agents[0]!.next).toBeNull();
    clock.ahead = 2 * 3_600_000 + 1000;
    set("two", { used: 0 });
    expect(await started(3)).toMatchObject({ home: "two", resume: true }); // what it had begun there goes on
  });
});

describe.each(["codex", "claude"] as const)("an account of %s whose login was revoked", (adapter) => {
  it("costs one turn, not one per task: the others go on elsewhere or wait, and one turn an hour tries it again", async () => {
    const { engine, dispatcher, root, set, turns, started, create, clock, blocked } = setup(adapter, { limits: { one: { refused: true }, two: { refused: true } }, accounts: { one: { parallel: 1 }, two: { parallel: 1 } } });
    const tasks = [1, 2, 3, 4].map(() => create());
    await dispatcher.start();
    await started(2);
    for (const { id } of tasks) await until(() => /"one" is held, .*"two" is held, /.test(engine.getTask(id).blocked ?? ""), "the reason on every task");
    expect(engine.all("select * from waits")).toEqual([]); // no task went to a person
    expect(engine.events({ after: 0 }).filter((e) => e.kind === "account.held")).toHaveLength(2);
    set("two", {});
    clock.ahead = 3_601_000;
    await until(() => turns().slice(2).some((t) => t.home === "two"), "the turn that tries");
    await new Promise((r) => setTimeout(r, 200));
    expect(turns()).toHaveLength(4); // one on each
    const trial = turns().find((t, i) => i > 1 && t.home === "two")!;
    endWith(engine, trial.turn, { kind: "done", result: "Done." });
    for (const { id } of tasks) writeFileSync(join(root, `go-${id}`), "");
    await started(5);
    expect(turns()[4]!.home).toBe("two");
    expect(await blocked(tasks.map((t) => t.id).find((id) => engine.getTask(id).state === "queued")!)).toBeTruthy();
  });
});

describe("a plugin that chooses", () => {
  it("still wins, sees what is known of every account, and may leave it to tjorch", async () => {
    const { registry, dispatcher, started, create, clock } = setup("codex", { limits: { one: { used: 10 }, two: { used: 50 } } });
    const requests: unknown[] = [];
    registry.register((request) => (requests.push(request), request.task.id === 1 ? { account: "two" } : null));
    registry.note("two", { quotas: [], credits: { balance: 5, unlimited: false, seenAt: new Date(Date.now() + clock.ahead).toISOString() } });
    create();
    await dispatcher.start();
    expect(await started(1)).toMatchObject({ home: "two" });
    create();
    expect(await started(2)).toMatchObject({ home: "one" });
    expect(requests[0]).toMatchObject({ candidates: ["one", "two"], accounts: [{ name: "one", heldUntil: null, credits: null }, { name: "two", credits: { balance: 5 } }] });
    expect(registry.quotas([{ name: "x", accounts: ["one", "two"] }], () => 0)).toMatchObject({ chosenByPlugin: true, agents: [{ next: null }] });
  });
});

describe("prepaid credits", () => {
  it("are never spent unless somebody said so: a turn that goes on with them is ended, and the task with the other account", async () => {
    const { engine, dispatcher, set, started, create } = setup("codex", { limits: { one: { used: 10 }, two: { used: 20 } } });
    create();
    await dispatcher.start();
    const first = await started(1);
    set("one", { used: 100, balance: 5000 });
    expect(await started(2)).toMatchObject({ home: "two" });
    expect(engine.getTurn(first.turn)).toMatchObject({ exit: "failed", failure: { kind: "quota" }, diagnostic: "the account's quota is used up, and its credits are not to be spent" });
  });

  it("are spent down to what is kept, after the quota of every other account", async () => {
    const { engine, dispatcher, registry, set, started, create, blocked } = setup("codex", { limits: { one: { used: 100, balance: 2500 }, two: { used: 99 } }, accounts: { one: { credits: 2000 } } });
    const of = (name: string) => registry.quotas([], () => 0).accounts.find((a) => a.account === name)!;
    const [a] = [create()];
    await dispatcher.start();
    await started(1);
    await until(() => of("one").credits?.balance === 2500, "the balance");
    create();
    await started(2);
    await until(() => of("two").used === 0.99, "the other account");
    expect(engine.getTask(a.id).state).toBe("running"); // beyond the quota, and it may
    expect(registry.choose({ agent: "x", candidates: ["one", "two"], session: null, bound: false }, () => 0)).toMatchObject({ account: "two" });
    set("two", { used: 100 });
    expect(await started(3)).toMatchObject({ home: "one", task: 2 });
    set("one", { used: 100, balance: 1999 });
    expect(await blocked(a.id)).toContain('the quota of the account "one" (5h) is used up');
  });

  it("without an end are money: they never count as free", () => {
    const { engine } = engineSetup();
    const accounts = new Accounts(engine, { plan: {}, billed: { credits: 0 } });
    const choose = (...candidates: string[]) => accounts.choose({ agent: "x", candidates, session: null, bound: false }, () => 0);
    const seenAt = engine.stamp();
    accounts.note("billed", { quotas: [], credits: { balance: null, unlimited: true, seenAt } });
    expect(choose("billed", "plan")).toMatchObject({ account: "plan" });
    accounts.note("plan", { quotas: [{ window: "5h", used: 1, resetAt: null, seenAt }] });
    expect(choose("billed", "plan")).toMatchObject({ reason: expect.stringContaining('every turn on the account "billed" is billed') });
    expect(choose("billed")).toMatchObject({ account: "billed" }); // whoever names only this one wants it
    accounts.note("billed", { quotas: [{ window: "5h", used: 1, resetAt: null, seenAt }] });
    expect(choose("billed")).toMatchObject({ reason: 'the quota of the account "billed" (5h) is used up' });
  });
});

describe("the choice between accounts", () => {
  const start = (config: Record<string, AccountConfig> = {}) => {
    const { engine, clock } = engineSetup();
    const accounts = new Accounts(engine, config);
    const running: Record<string, number> = {};
    const note = (name: string, ...used: number[]) => accounts.note(name, { quotas: used.map((u, i) => ({ window: `w${i}`, used: u, resetAt: new Date(clock.now().getTime() + 3_600_000).toISOString(), seenAt: engine.stamp() })) });
    const choose = (candidates: string[], more: { session?: string; bound?: boolean } = {}) => {
      const choice = accounts.choose({ agent: "x", candidates, session: null, bound: false, ...more }, (name) => running[name] ?? 0);
      return "reason" in choice ? choice.reason : choice.account;
    };
    /** The accounts of several turns, one after the other. */
    const series = (n: number, candidates: string[]) => Array.from({ length: n }, () => {
      const account = choose(candidates);
      accounts.begins(account);
      return account;
    });
    return { accounts, note, choose, series, running, clock };
  };

  it("looks at the fullest window, then at the running turns", () => {
    const { note, choose, running } = start();
    note("a", 0.1, 0.8);
    note("b", 0.5, 0.5);
    expect(choose(["a", "b"])).toBe("b");
    note("a", 0.5, 0.2);
    running.a = 1;
    expect(choose(["a", "b"])).toBe("b");
    running.b = 2;
    expect(choose(["a", "b"])).toBe("a");
  });

  it("neither prefers an account nobody knows anything about for ever, nor forgets it", () => {
    const { note, series } = start();
    expect(series(4, ["a", "b"])).toEqual(["a", "b", "a", "b"]);
    note("a", 0.4);
    note("c", 0.7);
    expect(series(4, ["a", "b", "c"])).toEqual(["a", "b", "a", "b"]);
  });

  it("leaves each account's reserve alone", () => {
    const { note, choose } = start({ a: { reserve: 0.5 }, b: { reserve: 0.1 } });
    note("a", 0.55);
    note("b", 0.8);
    expect(choose(["a", "b"])).toBe("b");
    note("b", 0.95);
    expect(choose(["a", "b"])).toMatch(/55 % of the quota of the account "a" .* kept for you; 95 % of the quota of the account "b"/);
  });

  it("waits for a place on the account of a session that has to go on, but not for its quota", () => {
    const { note, choose, running } = start({ a: { parallel: 1 }, b: {} });
    running.a = 1;
    expect(choose(["a", "b"], { session: "a" })).toBe("b");
    expect(choose(["a", "b"], { session: "a", bound: true })).toBe('the account "a" already runs 1 turns');
    note("a", 1);
    expect(choose(["a", "b"], { session: "a", bound: true })).toBe("b");
  });
});

describe("what is unknown of an idle account", () => {
  const start = async (limits: Record<string, Limits>, programTimeoutMs = 10_000, adapter: "codex" | "claude" = "codex") => {
    const s = setup(adapter, { limits, programTimeoutMs });
    await s.dispatcher.connect();
    const running: Record<string, number> = {};
    const log: string[] = [];
    const inquiries = new Inquiries({ engine: s.engine, runners: s.dispatcher.runners, accounts: s.registry, running: (_runner, name) => running[name] ?? 0, log: (message) => log.push(message) });
    const poll = () => (inquiries.poll(), inquiries.idle());
    const said = () => s.registry.quotas([], () => 0).accounts;
    return { ...s, inquiries, running, log, poll, said, asked: () => s.lines<{ home: string }>("asked").map((a) => a.home.split("/").at(-1)) };
  };

  it("is asked of its program, one account at a time and rarely, never beside a turn", async () => {
    const { poll, asked, said, running, inquiries, set } = await start({ one: { used: 40 }, two: { used: 70, balance: 1234.5 } });
    running.one = 1;
    inquiries.poll();
    await poll();
    expect(asked()).toEqual(["two"]);
    expect(said()).toMatchObject([{ account: "one", state: "unknown" }, { account: "two", used: 0.7, windows: [{ window: "5h" }], credits: { balance: 1234.5, unlimited: false }, creditsDownTo: null }]);
    running.one = 0;
    await poll();
    set("one", { used: 50 });
    await poll();
    expect(asked()).toEqual(["two", "one"]);
    expect(said()[0]).toMatchObject({ used: 0.4 });
  });

  it("stays unknown when the program does not say it, and that is said once", async () => {
    const { poll, asked, said, log } = await start({ one: { away: true }, two: { silent: true } }, 1500);
    await poll();
    await poll();
    await poll();
    expect(asked().sort()).toEqual(["one", "two"]);
    expect(said().map((a) => a.state)).toEqual(["unknown", "unknown"]);
    expect(log).toEqual(['how much of the account "one" is used stays unknown: not logged in', 'how much of the account "two" is used stays unknown: the program did not answer within 1.5 seconds']);
  });

  it("is not asked of a program that has no documented way to say it", async () => {
    const { poll, asked, said, log } = await start({}, undefined, "claude");
    await poll();
    expect(asked()).toEqual([]);
    expect(log).toEqual([]);
    expect(said().map((a) => a.state)).toEqual(["unknown", "unknown"]);
  });
});
