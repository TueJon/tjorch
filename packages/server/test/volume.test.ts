// What an app needs all the time stays fast after a year of work: 5,000 finished and 100 open tasks,
// 500,000 turns and a million events.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TjorchClient, type EndTurn, type UsageBy } from "@tjorch/client";
import { person } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";

const DONE = 5000;
const OPEN = 100;
const TURNS = 500_000;
const LIMIT_MS = 50;
/** Usage is asked for now and then, by one person: that of a month, and that of the year, which reads every turn. */
const MONTH_LIMIT_MS = 200;
const YEAR_LIMIT_MS = 1500;

const jo = person("jo");
let server: Running;
let api: TjorchClient;

beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), "tjorch-volume-"));
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: home }), maxParallel: 0, turnBudget: null, tickMs: 60_000, agents: { a: { command: "true" } }, log: () => {} });
  api = new TjorchClient({ url: server.url, token: server.operatorToken });
  const { engine, automations } = server;
  const automation = automations.create({ schedule: "0 0 1 1 *", goal: "watch the sites", agent: "a", writes: [] }, jo);
  const ask: EndTurn = { kind: "ask", notes: "n", decision: { title: "Deploy version 2 of the shop?", background: "Why now.", options: [{ label: "Yes", effect: "It happens.", recommended: true }, { label: "No", effect: "It happens." }], evidence: { reasoning: "r".repeat(5000) } } };
  engine.tx(() => {
    for (let i = 1; i <= DONE + OPEN; i++) {
      const task = engine.createTask({ goal: `Task ${i}: repair the ${["invoice", "login", "backup", "search"][i % 4]} of site ${i}\n${"Details of the work. ".repeat(40)}`, agent: "a", writes: [], project: `p${i % 12}`, automationId: i % 3 ? undefined : automation.id }, jo);
      engine.references.link(task.id, { kind: "pull_request", id: `acme/web#${i >> 1}`, state: "open" }, jo);
      const claim = engine.claim(task.id, { adapter: "generic", account: "a", cwd: home })!;
      engine.endWith(claim.turn.id, claim.token, i % 2 ? ask : { kind: "done", result: `Repaired.\n${"r".repeat(800)}` });
      engine.endTurn(claim.turn.id, { exit: "ok", usage: { inputTokens: 9000, cachedTokens: 0, outputTokens: 100, contextTokens: 9100 } });
      const decision = engine.activeDecision(task.id);
      if (decision && i <= DONE) engine.decisions.answer([{ decision: decision.id, revision: 1, reject: true }], jo);
      if (!decision && i > DONE) engine.reopen(task.id, "once more", jo);
    }
    // The rest of the year directly, or the test would take as long as the year's writing.
    const perTask = Math.ceil(TURNS / (DONE + OPEN));
    engine.run(
      `with recursive n(i) as (select 2 union all select i + 1 from n where i <= ?)
       insert into turns (task_id, seq, agent, account, token_hash, marker, started_at, ended_at, exit, input_tokens, output_tokens)
       select t.id, n.i, 'a', 'a', 'h', 'm', strftime('%Y-%m-%dT%H:%M:%fZ', t.created_at, '-' || (t.id * 1440 * 360 / ${DONE + OPEN} + n.i * 10) || ' minutes'), t.created_at, 'ok', 9000, 100 from tasks t join n on n.i <= ?`,
      perTask, perTask,
    );
    engine.run("insert into events (task_id, turn_id, actor, kind, payload, at) select task_id, id, 'tjorch:', 'turn.started', '{}', started_at from turns union all select task_id, id, 'tjorch:', 'turn.ended', '{}', ended_at from turns");
  });
  engine.db.exec("analyze");
}, 120_000);
afterAll(() => server?.close());

/** The median of several calls; the first may still find a cold cache. */
async function measure(call: () => Promise<unknown>): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < 7; i++) {
    const began = performance.now();
    await call();
    times.push(performance.now() - began);
  }
  return times.sort((a, b) => a - b)[3]!;
}

describe("after a year", () => {
  it(`every list, the search and a task answer within ${LIMIT_MS} ms`, async () => {
    const past = await api.tasks({ state: "done,closed", limit: 200 });
    const deep = async (pages: number) => {
      let cursor = past.next!;
      for (let i = 0; i < pages; i++) cursor = (await api.tasks({ state: "done,closed", limit: 200, cursor })).next!;
      return cursor;
    };
    const far = await deep(20);
    const open = (await api.tasks()).items[0]!;
    const calls: Record<string, () => Promise<unknown>> = {
      "open tasks": () => api.tasks({ limit: 200 }),
      "tasks that need a person": () => api.tasks({ needs: "person" }),
      "finished tasks": () => api.tasks({ state: "done,closed" }),
      "finished tasks, page 21": () => api.tasks({ state: "done,closed", cursor: far }),
      "finished tasks of a project": () => api.tasks({ state: "done,closed", project: "p5" }),
      "open decisions": () => api.decisions(),
      "answered decisions": () => api.decisions({ state: "answered" }),
      "answered decisions with a word": () => api.decisions({ state: "answered", q: "deploy" }),
      search: () => api.search("invoice site"),
      "search for one task": () => api.search("task 4711"),
      references: () => api.references(),
      waits: () => api.waits(),
      automations: () => api.automations(),
      "one task": () => api.task(open.id),
      "turns of a task": () => api.turns(open.id),
      "latest events": () => api.events({ after: server.engine.lastEventId() - 100 }),
      status: () => api.status(),
      quotas: () => api.quotas(),
    };
    const times: Record<string, number> = {};
    for (const [name, call] of Object.entries(calls)) times[name] = Math.round((await measure(call)) * 10) / 10;
    if (process.env.TJORCH_SHOW_TIMES) console.log(times);
    expect(server.engine.one("select count(*) n from turns")!.n).toBeGreaterThanOrEqual(TURNS);
    expect(Object.entries(times).filter(([, ms]) => ms >= LIMIT_MS)).toEqual([]);
  });

  it(`the usage of a month is added up within ${MONTH_LIMIT_MS} ms and that of the year within ${YEAR_LIMIT_MS} ms`, async () => {
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    const times: Record<string, number[]> = {};
    for (const by of [["day"], ["model"], ["day", "project"], ["day", "task"]] as UsageBy[][]) times[by.join()] = [Math.round(await measure(() => api.usage({ by }))), Math.round(await measure(() => api.usage({ by, from: day(366) })))];
    if (process.env.TJORCH_SHOW_TIMES) console.log(times);
    expect((await api.usage({ from: day(366) })).total.turns).toBe(server.engine.one("select count(*) n from turns")!.n);
    expect(Object.entries(times).filter(([, [month, year]]) => month! >= MONTH_LIMIT_MS || year! >= YEAR_LIMIT_MS)).toEqual([]);
  }, 60_000);

  it("a tick, the start of a turn, its brief and a question of an automation do not slow down either", async () => {
    const { engine } = server;
    const tasks = engine.queue().slice(0, 7);
    /** The median of several, each on another task. */
    const time = (what: (task: number) => unknown) => {
      const each = tasks.map(({ id }) => {
        const began = performance.now();
        what(id);
        return performance.now() - began;
      });
      return each.sort((x, y) => x - y)[3]!;
    };
    const turns = new Map<number, number>();
    const times = {
      tick: time(() => engine.tick()),
      start: time((id) => turns.set(id, engine.claim(id, { adapter: "generic", account: "a", cwd: "/" })!.turn.id)),
      brief: time((id) => engine.briefData(turns.get(id)!)),
      questions: time(() => engine.decisions.askedThisMonth(1)),
    };
    if (process.env.TJORCH_SHOW_TIMES) console.log(times);
    expect(Object.entries(times).filter(([, ms]) => ms >= LIMIT_MS)).toEqual([]);
  });
});
