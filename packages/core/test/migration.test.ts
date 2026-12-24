import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MIGRATIONS } from "../src/db.js";
import { Automations, Engine, openDb } from "@tjorch/core";
import { beginAt, nobodyThere } from "./docks.js";
import { jo } from "./helpers.js";

/** Writes a row; what is not given is null or the default of the column. */
function insert(db: DatabaseSync, table: string, row: Record<string, string | number | object>): void {
  const values = Object.values(row).map((v) => (typeof v === "object" ? JSON.stringify(v) : v));
  db.prepare(`insert into ${table} (${Object.keys(row).join(", ")}) values (${values.map(() => "?").join(", ")})`).run(...values);
}

it("a database of the first version goes through every migration with all that is in it", () => {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-migration-"));
  const path = join(dir, "tjorch.db");
  const old = new DatabaseSync(path);
  old.exec(MIGRATIONS[0]!);
  old.exec("pragma application_id = 1953132402; pragma user_version = 1");
  const at = "2026-01-01T00:00:00.000Z";
  const task = { goal: "Repair the login", context: { provider: "dir", ref: "/x" }, writes: [], agent: "a", person: "jo", created_by: "person:jo", created_at: at, updated_at: at };
  insert(old, "automations", { title: "Nightly look", schedule: "0 3 * * *", goal: "look", agent: "a", context: { provider: "agentdock", ref: "shop", options: { with: ["lab"] } }, writes: [], person: "jo", remind_after_hours: 168, catch_up_minutes: 60, created_at: at });
  insert(old, "tasks", { ...task, title: "Login", state: "waiting" });
  insert(old, "tasks", { ...task, title: "Shop", state: "done", result: "Repaired", finished_at: at, context: { provider: "agentdock", ref: "shop", options: { with: ["lab"] } }, automation_id: 1 });
  const decision = { task_id: 1, person: "jo", options: [{ id: "1", label: "Yes", recommended: true }, { id: "2", label: "No", recommended: false }], until: "2099-01-01T00:00:00.000Z", asked_at: at, action: { class: "merge", targets: ["x"], facts: {}, option: "1" }, rule: "always", group_key: "g" };
  insert(old, "decisions", { ...decision, question: "Merge the login?", done: "fixed it", effect: "goes live", risk: { level: "low", text: "none known" }, answer: { option: "1", text: null, reject: false, by: { kind: "rule", id: "1" }, at, effectiveAt: at }, effective_at: at, premise: { name: "git:commit", args: {} } });
  insert(old, "waits", { task_id: 1, kind: "decision", reason: "Merge the login?", until: decision.until, decision_id: 1, created_at: at });
  // A task that worked in worktrees, the second one of a repository with a space in its name, and one that never began.
  const writes = [{ directory: "/src/api", worktree: true, base: null }, { directory: "/src/the shop", worktree: true, base: null }, { directory: "/src/web", worktree: false, base: null }];
  insert(old, "tasks", { ...task, title: "Both", goal: "g", state: "waiting", writes });
  insert(old, "tasks", { ...task, title: "Later", goal: "g", state: "queued", writes });
  insert(old, "turns", { task_id: 3, seq: 1, agent: "a", account: "a", token_hash: "h", marker: "123@agent", started_at: at, ended_at: at, exit: "ok", ending: { kind: "ask", decision: { question: "Now?", evidence: { reasoning: "a long one" } } } });
  // Its terminal was open when that version ended.
  insert(old, "sessions", { task_id: 3, adapter: "claude", account: "a", native_id: "s1", held_by: "jo", terminal_marker: "456@agent", created_at: at, last_used_at: at });
  insert(old, "sessions", { task_id: 2, adapter: "claude", account: "a", native_id: "s2", created_at: at, last_used_at: at });
  insert(old, "waits", { task_id: 3, kind: "time", reason: "later", until: decision.until, created_at: at });
  for (const created_at of ["2025-12-31T00:00:00.000Z", at]) insert(old, "messages", { task_id: 3, actor: "person:jo", text: "go on", created_at, effective_at: at });
  insert(old, "attachments", { task_id: 3, message_id: 1, name: "shot.png", media_type: "image/png", size: 5, actor: "person:jo", created_at: at });
  insert(old, "rules", { title: "Merging", person: "jo", class: "merge", targets: ["x"], conditions: {}, created_at: at });
  insert(old, "rule_uses", { rule_id: 1, decision_id: 1, task_id: 1, at });
  insert(old, "refs", { kind: "pull_request", ref_id: "acme/web#1", title: "Login", state: "open", updated_at: at });
  insert(old, "refs", { kind: "issue", ref_id: "nobody", updated_at: at });
  for (const id of [1, 2]) insert(old, "task_refs", { task_id: id, ref: 1 });
  old.close();

  const db = openDb(path);
  const engine = new Engine(db, { operator: "jo" });
  beginAt(engine, dir);
  expect(engine.getTask(1)).toMatchObject({ space: "jo", dock: dir, docks: [], state: "waiting" });
  expect(engine.getTask(2)).toMatchObject({ space: "jo", dock: "shop", docks: ["lab"], result: "Repaired" });
  expect(new Automations(engine, nobodyThere(engine)).get(1)).toMatchObject({ space: "jo", trigger: "schedule", schedule: "0 3 * * *", docks: ["lab"], removedAt: null });
  const places = [{ checkout: "/src/api", path: "task-3/api" }, { checkout: "/src/the shop", path: "task-3/2-the shop" }];
  const own = { state: "there", branch: "tjorch/task-3" };
  // The runner has the worktrees among its records, as something the server has not heard of yet.
  expect(engine.all("select * from worktrees")).toEqual([]);
  expect(engine.one("select min(r.rev) > (select max(rev) from runners) as unheard from runner_records r where kind = 'tree'")).toEqual({ unheard: 1 });
  const trees = engine.all("select body from runner_records where kind = 'tree' order by rev").map(({ body }) => JSON.parse(body as string));
  expect(trees).toEqual(places.map((place) => expect.objectContaining({ ...own, ...place, task: engine.refOf(3), over: false, user: "agent", mark: expect.stringMatching(/^[0-9a-f]{16}$/) })));
  // So it has the terminal, whose program it ends before it starts anything, and which this server knows nothing of.
  const open = engine.all("select name, body from runner_records where kind = 'run' and body ->> 'purpose' = 'terminal'").map(({ name, body }) => ({ name, ...JSON.parse(body as string) }));
  expect(open).toMatchObject([{ name: "456@agent", mark: "456@agent", resume: "s1", phase: "begun" }]);
  expect(engine.one("select count(*) n from terminals")).toEqual({ n: 0 });
  // What a turn has asked is a question of its own, and that has the evidence.
  expect(engine.one("select ending ->> '$.decision' asked from turns")).toEqual({ asked: '{"question":"Now?"}' });
  expect(engine.one("select after_message from waits where task_id = 3")).toEqual({ after_message: 1 }); // the second one was said during the wait
  expect(engine.all("select * from attachments")).toEqual([{ id: 1, task_id: 3, message_id: 1, name: "shot.png", media_type: "image/png", size: 5, hash: null, gone: 0, actor: "person:jo", created_at: at }]);
  for (const id of [1, 2]) expect(engine.references.of(id)).toMatchObject([{ kind: "pull_request", id: "acme/web#1", title: "Login", state: "open" }]);
  expect(engine.references.link(1, { kind: "pull_request", id: "acme/web#1", state: "merged" }, jo)).toMatchObject({ title: "Login" });
  expect(engine.references.of(2)).toMatchObject([{ state: "merged" }]); // one record for all tasks of the space
  expect(db.prepare("select count(*) as n from refs").get()).toEqual({ n: 1 }); // one no task is about is dropped
  // Nobody has answered this question yet: rules are gone, and what one had said has not taken effect.
  expect(engine.getDecision(1)).toMatchObject({ state: "open", revision: 2, title: "Merge the login?", background: "", details: "Done so far: fixed it\nIt starts: goes live\nRisk (low): none known", options: [{ label: "Yes", effect: "" }, { label: "No" }] });
  engine.decisions.answer([{ decision: 1, revision: 2, option: "1" }], jo, 0);
  const found = (text: string) => engine.lists.search({ text, finished: true }, {}).items.map((h) => `${h.kind} ${h.id}`).sort();
  expect(found("login")).toEqual(["decision 1", "task 1", "task 2"]);
  expect(found("nightly")).toEqual(["automation 1"]);
  for (const table of ["people", "invitations", "logins", "plugins"]) expect(db.prepare(`select count(*) as n from ${table}`).get()).toEqual({ n: 0 });
  expect(db.prepare("pragma user_version").get()).toEqual({ user_version: MIGRATIONS.length });
  // Nothing is left that nobody uses.
  const schema = JSON.stringify(db.prepare("select name, sql from sqlite_master where name not like 'search_%'").all());
  for (const gone of ["rule", "group_key", "action text", "context text", "questions_per_month"]) expect(schema).not.toContain(gone);
  expect(db.prepare("pragma foreign_key_check").all()).toEqual([]);
});

it("values of the first version that cannot be read do not keep the server from starting; a person hears of each", () => {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-migration-"));
  const path = join(dir, "tjorch.db");
  const old = new DatabaseSync(path);
  old.exec(MIGRATIONS[0]!);
  old.exec("pragma application_id = 1953132402; pragma user_version = 1");
  const at = "2026-01-01T00:00:00.000Z";
  const task = { goal: "g", context: { provider: "dir", ref: "/x" }, writes: [], agent: "a", person: "jo", created_by: "person:jo", created_at: at, updated_at: at };
  insert(old, "tasks", { ...task, title: "One", state: "waiting", context: "{one" });
  insert(old, "tasks", { ...task, title: "Two", state: "waiting" });
  insert(old, "tasks", { ...task, title: "Three", state: "waiting", writes: "[3" });
  insert(old, "turns", { task_id: 2, seq: 1, agent: "a", account: "a", token_hash: "h", marker: "m", started_at: at, ending: "{ending" });
  insert(old, "decisions", { task_id: 2, person: "jo", question: "Now?", options: "[two", until: "2099-01-01T00:00:00.000Z", asked_at: at, risk: "it may break", answer: "yes" });
  for (const id of [1, 2, 3]) insert(old, "waits", id === 2 ? { task_id: 2, kind: "decision", reason: "Now?", until: "2099-01-01T00:00:00.000Z", decision_id: 1, created_at: at } : { task_id: id, kind: "time", reason: "later", until: "2099-01-01T00:00:00.000Z", created_at: at });
  old.close();

  const engine = new Engine(openDb(path), { operator: "jo" });
  expect(engine.mend()).toBe(5);
  beginAt(engine, dir);
  expect(engine.listTasks().map((t) => t.id).sort()).toEqual([1, 2, 3]);
  expect(engine.activeWait(1)).toMatchObject({ kind: "person", reason: expect.stringContaining("tasks.docks was {one") });
  expect(engine.activeWait(3)).toMatchObject({ kind: "person", reason: expect.stringContaining("tasks.writes was [3") });
  expect(engine.events().filter((e) => e.kind === "record.mended").map((e) => e.payload.was).sort()).toEqual(["[3", "[two", "yes", "{ending", "{one"]);
  expect(engine.getDecision(1).details).toContain("it may break");
});
