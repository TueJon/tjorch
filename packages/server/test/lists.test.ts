// Lists, search, references, attachments and evidence: what an app shows.
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TjorchClient, type EndTurn, type NewTask, type Page, type PageQuery } from "@tjorch/client";
import { forgetFiles, person, renderBrief, service } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";
import { endWith } from "../../core/test/helpers.js";

const jo = person("jo");
let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** A server that starts no agents; the tests play them through the engine. */
async function start() {
  const home = mkdtempSync(join(tmpdir(), "tjorch-lists-"));
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: home }), maxParallel: 0, agents: { a: { command: "true" } }, log: () => {} });
  const { engine, automations } = server;
  engine.spaces.update("jo", { revision: 1, members: ["jo", "kim"] }, jo);
  const api = new TjorchClient({ url: server.url, token: server.operatorToken });
  const create = (goal: string, extra: Partial<NewTask> = {}) => engine.createTask({ goal, agent: "a", writes: [], ...extra }, jo);
  /** One clean turn. */
  const turn = (id: number, ending: EndTurn) => {
    const c = engine.claim(id, { adapter: "generic", account: "a", cwd: home })!;
    endWith(engine, c.turn.id, { notes: "n", ...ending });
    engine.endTurn(c.turn.id, { exit: "ok" });
  };
  const done = (id: number, result = "ok") => turn(id, { kind: "done", result });
  return { api, engine, automations, home, create, turn, done };
}

const pages = async <T>(list: (query: PageQuery) => Promise<Page<T>>, limit: number): Promise<T[][]> => {
  const result: T[][] = [];
  for (let cursor: string | undefined; ; ) {
    const { items, next } = await list({ cursor, limit });
    result.push(items);
    if (next === null) return result;
    cursor = next;
  }
};

describe("lists", () => {
  it("come in pages that neither skip nor repeat, also when something is added in between", async () => {
    const { api, create } = await start();
    for (let i = 1; i <= 7; i++) create(`task ${i}`);
    expect((await pages((q) => api.tasks(q), 3)).map((p) => p.map((t) => t.id))).toEqual([[7, 6, 5], [4, 3, 2], [1]]);
    const first = await api.tasks({ limit: 3 });
    create("in between");
    expect((await api.tasks({ limit: 3, cursor: first.next! })).items.map((t) => t.id)).toEqual([4, 3, 2]);
    await expect(api.tasks({ limit: 1000 })).rejects.toThrow(/from 1 to 200/);
    await expect(api.tasks({ cursor: "nonsense" })).rejects.toThrow(/not a cursor/);
    let all = 0;
    for await (const task of api.all((q) => api.tasks(q))) all += task.id > 0 ? 1 : 0;
    expect(all).toBe(8);
  });

  it("give the tasks that are named and the questions of one, in whatever state and whomever they work for, but none of a space one is not in", async () => {
    const { api, engine, create, done, turn, home } = await start();
    const [mine, over, theirs] = [create("mine"), create("over"), create("theirs", { person: "kim" })];
    done(over.id);
    engine.spaces.create({ title: "closed", dock: home, members: ["kim"] }, person("kim"));
    const hidden = engine.createTask({ goal: "hidden", agent: "a", writes: [], space: "closed" }, person("kim"));
    expect((await api.tasks({ ids: [mine.id, over.id, theirs.id, hidden.id, 999].join() })).items.map((t) => [t.id, t.state])).toEqual([[theirs.id, "queued"], [over.id, "done"], [mine.id, "queued"]]);
    await expect(api.tasks({ ids: "1,x" })).rejects.toThrow(/ids must be numbers/);
    for (const { id } of [mine, theirs, hidden]) turn(id, { kind: "ask", decision: { title: `Question ${id}?`, background: "Why now." } });
    const asked = async (task: number) => (await api.decisions({ task, person: "*" })).items.map((d) => d.title);
    expect(await asked(theirs.id)).toEqual([`Question ${theirs.id}?`]);
    expect(await asked(hidden.id)).toEqual([]);
  });

  it("return finished tasks only when asked, the last finished first", async () => {
    const { api, engine, create, done } = await start();
    const [a, b, c, d] = ["a", "b", "c", "d"].map((goal) => create(goal));
    const tick = () => new Promise((r) => setTimeout(r, 2)); // finished in different milliseconds
    done(c!.id), await tick();
    done(a!.id, `Done.\n${"x".repeat(1000)}`), await tick();
    engine.close(b!.id, "not needed", jo);
    expect((await api.tasks()).items.map((t) => t.id)).toEqual([d!.id]);
    const past = await pages((q) => api.tasks({ ...q, state: "done,closed" }), 2);
    expect(past.map((p) => p.map((t) => t.id))).toEqual([[b!.id, a!.id], [c!.id]]);
    // Lists are small: no goal, no notes, a shortened result.
    expect(past[0]![1]).not.toHaveProperty("goal");
    expect(past[0]![1]!.result).toHaveLength(301);
  });

  it("show people what is theirs, everybody's on request, and what needs a person", async () => {
    const { api, engine, create, turn } = await start();
    const [mine, kims, stuck, asks, put] = [create("mine"), create("kim's", { person: "kim" }), create("stuck"), create("asks"), create("put off")];
    turn(stuck!.id, { kind: "stuck", reason: "no access" });
    turn(asks!.id, { kind: "ask", decision: { title: "Which?", background: "Why now." } });
    turn(put!.id, { kind: "ask", decision: { title: "Later?", background: "Why now." } });
    engine.decisions.snooze([2], { until: "2099-01-01T00:00:00Z", reason: "next century" }, jo);
    const ids = async (query: Parameters<typeof api.tasks>[0]) => (await api.tasks(query)).items.map((t) => t.id);
    expect(await ids({})).not.toContain(kims!.id);
    expect(await ids({ person: "*" })).toContain(kims!.id);
    expect(await ids({ person: "kim" })).toEqual([kims!.id]);
    expect(await ids({ needs: "person" })).toEqual([asks!.id, stuck!.id]);
    expect((await api.tasks({ needs: "person" })).items[1]!.wait).toMatchObject({ kind: "person", reason: "no access" });
    expect((await api.decisions()).items.map((d) => d.title)).toEqual(["Which?"]);
    expect((await api.decisions({ state: "snoozed" })).items[0]).toMatchObject({ title: "Later?", snooze: { reason: "next century" } });
    expect((await api.decisions({ person: "kim" })).items).toEqual([]);
    void mine;
  });

  it("keep the history of answers, which can be searched", async () => {
    const { api, engine, create, turn } = await start();
    for (const question of ["Deploy the shop?", "Deploy the blog?", "Rename the table?"]) turn(create("t", { project: "web" }).id, { kind: "ask", decision: { title: question, background: "Why now." } });
    engine.decisions.answer([1, 2, 3].map((decision) => ({ decision, revision: 1, text: `answer ${decision}` })), jo);
    expect((await api.decisions()).items).toEqual([]);
    expect((await api.decisions({ state: "answered" })).items.map((d) => d.answer!.text)).toEqual(["answer 3", "answer 2", "answer 1"]);
    expect((await api.decisions({ state: "answered", task: 2 })).items.map((d) => d.title)).toEqual(["Deploy the blog?"]);
    expect((await api.decisions({ state: "answered", q: "deploy sho" })).items).toMatchObject([{ title: "Deploy the shop?", answer: { by: jo }, task: { project: "web" } }]);
  });

  it("exist for automations with their last run, turns, messages and waits", async () => {
    const { api, engine, automations, create, turn, done } = await start();
    const a = automations.create({ schedule: "0 0 1 1 *", goal: "look", agent: "a", writes: [] }, jo);
    await automations.run(a.id, jo);
    expect((await api.automations()).items).toMatchObject([{ id: a.id, lastRun: { outcome: "task" }, recent: ["task"], questionsThisMonth: 0 }]);
    expect((await api.automationRuns(a.id)).items).toHaveLength(1);
    const task = create("t");
    turn(task.id, { kind: "stuck", reason: "one" });
    engine.message(task.id, "go on", jo);
    done(task.id);
    expect((await api.turns(task.id)).items.map((t) => t.seq)).toEqual([2, 1]);
    expect((await api.messages(task.id)).items.map((m) => m.text)).toEqual(["go on"]);
    expect((await api.waitHistory(task.id)).items).toMatchObject([{ reason: "one", closedCause: "message" }]);
  });
});

describe("what tasks wait for", () => {
  it("comes in pages, one entry per condition, and is people's own unless they ask for more", async () => {
    const { api, engine, create, turn } = await start();
    const tasks = [1, 2, 3, 4, 5].map((i) => create(`t${i}`, i === 5 ? { person: "kim" } : {}));
    for (const t of tasks) turn(t.id, { kind: "stuck", reason: `no access ${t.id}` });
    const first = await api.waits({ limit: 2 });
    engine.resume(first.items[0]!.tasks[0]!, jo); // its entry is gone; the others stay where they were
    const rest = await pages((q) => api.waits({ ...q, cursor: q.cursor ?? first.next! }), 2);
    expect([...first.items, ...rest.flat()].flatMap((w) => w.tasks).sort()).toEqual([1, 2, 3, 4]);
    expect((await api.waits({ person: "*" })).items.flatMap((w) => w.tasks)).toContain(5);
  });
});

describe("commands", () => {
  it("answer with the task and what it waits for, not with its whole history", async () => {
    const { api, create } = await start();
    const task = create("t");
    expect(Object.keys(await api.taskCommand(task.id, { command: "stop" }))).toEqual(["task", "wait", "decision"]);
    expect(Object.keys(await api.createTask({ goal: "g", agent: "a" }))).toEqual(["task", "wait", "decision"]);
  });
});

describe("search", () => {
  it("finds tasks, questions and automations by beginnings of words, accents aside, the title before the text", async () => {
    const { api, automations, create, turn, done } = await start();
    const invoice = create("Rechnungslauf auf Version 2 umstellen\nDie Größe der Datei prüfen");
    const mention = create("Something else\nmentions the Rechnungslauf only in passing");
    done(create("Old task").id, "the rechnungslauf was moved");
    turn(invoice.id, { kind: "ask", decision: { title: "Rechnungslauf einschalten?", background: "Why now." } });
    automations.create({ schedule: "0 0 1 1 *", goal: "watch", title: "Rechnungslauf nightly", agent: "a", writes: [] }, jo);
    const hits = (await api.search("rechn", { finished: true })).items;
    expect(new Set(hits.map((h) => h.kind))).toEqual(new Set(["task", "decision", "automation"]));
    expect(hits).toHaveLength(5);
    expect(hits.findIndex((h) => h.kind === "task" && h.id === invoice.id)).toBeLessThan(hits.findIndex((h) => h.kind === "task" && h.id === mention.id));
    expect((await api.search("version umst")).items).toMatchObject([{ kind: "task", id: invoice.id, state: "waiting" }]);
    expect((await api.search("GROSSE")).items).toEqual([]); // ß is no ss
    expect((await api.search("grö")).items).toHaveLength(1);
    expect((await api.search("rechnungslauf", { kind: "automation" })).items).toHaveLength(1);
    expect((await pages((q) => api.search("rechnungslauf", { ...q, finished: true }), 4)).map((p) => p.length)).toEqual([4, 1]);
  });

  it("leaves out what the lists leave out: what is finished, and what is somebody else's", async () => {
    const { api, engine, create, turn, done } = await start();
    const [mine, old, kims] = [create("Umzug planen"), create("Umzug bezahlen"), create("Umzug von Kim", { person: "kim" })];
    done(old!.id);
    turn(mine!.id, { kind: "ask", decision: { title: "Umzug am Montag?", background: "Why now." } });
    turn(kims!.id, { kind: "ask", decision: { title: "Umzug am Dienstag?", background: "Why now." } });
    const found = async (query = {}) => (await api.search("umzug", query)).items.map((h) => `${h.kind} ${h.id}`).sort();
    expect(await found()).toEqual(["decision 1", `task ${mine!.id}`]);
    expect(await found({ person: "kim" })).toEqual(["decision 2", `task ${kims!.id}`]);
    engine.decisions.answer([{ decision: 1, revision: 1, text: "yes" }], jo);
    expect(await found()).toEqual([`task ${mine!.id}`]);
    expect(await found({ finished: true, person: "*" })).toEqual(["decision 1", "decision 2", `task ${mine!.id}`, `task ${old!.id}`, `task ${kims!.id}`]);
  });

  it("pages through what was found, whatever is added or changes its rank meanwhile", async () => {
    const { api, create } = await start();
    for (let i = 1; i <= 7; i++) create(`Bericht ${i}\n${"mit vielen Worten ".repeat(i)}`);
    const first = await api.search("bericht", { limit: 3 });
    create("Bericht Bericht Bericht"); // would be the first of all
    const rest = await pages((q) => api.search("bericht", { ...q, cursor: q.cursor ?? first.next! }), 3);
    expect([...first.items, ...rest.flat()].map((h) => h.id).sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    await expect(api.search("bericht", { limit: 0 })).rejects.toThrow(/from 1 to 200/);
    await expect(api.search("bericht", { cursor: (await api.tasks({ limit: 1 })).next! })).rejects.toThrow(/another list/);
    await expect(api.tasks({ limit: 0 })).rejects.toThrow(/from 1 to 200/);
    await expect(api.events({ after: 0, limit: 3000 })).rejects.toThrow(/from 1 to 2000/);
  });

  it("takes what is typed as words, never as a query language, and follows changes", async () => {
    const { api, engine, create, turn } = await start();
    const task = create('NEAR("x" OR title:*');
    for (const q of ['"', "NEAR(", 'x" OR "y', "title:near", "-near"]) await api.search(q).catch((err: Error) => expect(err.message).toMatch(/at least one word/));
    expect((await api.search('near("x"')).items).toHaveLength(1);
    turn(task.id, { kind: "stuck", reason: "r", notes: "blocked by the firewall" });
    expect((await api.search("firewall")).items).toMatchObject([{ id: task.id }]);
    engine.resume(task.id, jo);
    turn(task.id, { kind: "stuck", reason: "r", notes: "all clear" });
    expect((await api.search("firewall")).items).toEqual([]);
  });
});

describe("references", () => {
  it("say what tasks are about, exist once however many name them, and group tasks", async () => {
    const { api, engine, create, done } = await start();
    const [fix, review, old] = [create("fix"), create("review"), create("old")];
    const pr = { kind: "pull_request", id: "acme/web#12" };
    await api.link(fix!.id, { ...pr, url: "https://example.com/12", title: "Fix the login", state: "open" });
    await api.link(review!.id, pr); // what is not said stays as it is
    await api.link(old!.id, { kind: "file", id: "src/login.ts" });
    done(old!.id);
    expect((await api.references()).items).toMatchObject([{ reference: { ...pr, state: "open", title: "Fix the login" }, tasks: [{ id: review!.id }, { id: fix!.id }] }]);
    expect((await api.references({ kind: "file", finished: true })).items).toHaveLength(1);
    await api.updateReference({ ...pr, state: "merged" });
    expect((await api.task(fix!.id)).references).toMatchObject([{ state: "merged" }]);
    expect((await api.tasks({ kind: pr.kind, ref: pr.id })).items.map((t) => t.id)).toEqual([review!.id, fix!.id]);
    expect((await api.tasks()).items.find((t) => t.id === fix!.id)!.references).toHaveLength(1);
    const changes = () => engine.events({ limit: 100 }).filter((e) => e.kind === "reference.changed").length;
    const before = changes();
    await api.updateReference({ ...pr, state: "merged" }); // nothing new, no event
    expect(changes()).toBe(before);
    // How far it is stands beside the state, and is replaced as a whole.
    await api.updateReference({ ...pr, state: "open", details: { checks: "failed", review: "approved" } });
    await api.updateReference({ ...pr, details: { draft: true, checks: "ok" } });
    await api.updateReference({ ...pr, title: "Fix it" });
    expect((await api.task(fix!.id)).references).toMatchObject([{ state: "open", title: "Fix it", details: { checks: "ok", draft: true } }]);
    expect((await api.references()).items[0]).toMatchObject({ space: "jo", reference: { details: { checks: "ok", draft: true } } });
    await expect(api.updateReference({ ...pr, details: { checks: "green" as "ok" } })).rejects.toThrow(/details.checks must be/);
    await api.unlink(review!.id, pr);
    expect((await api.task(review!.id)).references).toEqual([]);
    await expect(api.link(fix!.id, { kind: "x", id: "y", url: "javascript:alert(1)" })).rejects.toThrow(/http/);
  });
});

describe("attachments", () => {
  it("are sent before a new task and come along with it, all or nothing, so that its first turn has them", async () => {
    const { api, engine } = await start();
    const send = async (name: string) => (await api.upload({ name, data: new Blob([name]) })).attachment;
    const [a, b, c] = [await send("a.txt"), await send("b.txt"), await send("c.txt")];
    expect(a).toMatchObject({ taskId: null, name: "a.txt", mediaType: "application/octet-stream", size: 5 });
    const { task } = await api.createTask({ goal: "read this", attachments: [a.id, b.id] });
    expect(engine.attachments.of(task.id).map((a) => a.name)).toEqual(["a.txt", "b.txt"]);
    expect(engine.events({ taskId: task.id, limit: 10 }).filter((e) => e.kind === "attachment.added").map((e) => e.payload)).toMatchObject([{ attachment: { id: a.id, taskId: task.id } }, { attachment: { id: b.id } }]);
    await expect(api.createTask({ goal: "read that", attachments: [c.id, a.id] })).rejects.toThrow(/no file 1 of yours waits for a task/);
    expect((await api.tasks()).items).toHaveLength(1);
    // Those nobody has named are gone after a day, and those of tasks are not.
    engine.run("update attachments set created_at = '2020-01-01T00:00:00.000Z'");
    engine.attachments.sweep();
    expect(engine.attachments.exists(c)).toBe(false);
    expect(() => engine.attachments.get(c.id)).toThrow(/does not exist/);
    expect(engine.attachments.exists(a)).toBe(true);
  });

  it("are named to the agent with the command that gets them, with the message they came with", async () => {
    const { api, engine, home, create } = await start();
    const task = create("t");
    const data = new Blob(["what the screen shows"]);
    const list = (await api.attach(task.id, { name: "Checkliste.pdf", mediaType: "application/pdf", data })).attachment;
    const shot = (await api.attach(task.id, { name: "screen.png", mediaType: "image/png", data })).attachment;
    await api.message(task.id, "see the picture", { attachments: [shot.id] });
    await expect(api.message(task.id, "again", { attachments: [shot.id] })).rejects.toThrow(/belongs to message 1/);
    const claim = engine.claim(task.id, { adapter: "generic", account: "a", cwd: home })!;
    const brief = renderBrief(engine.briefs.of(claim.turn.id));
    expect(brief).toContain(`## Files added to this task\n- Checkliste.pdf; get it with: tjorch turn fetch ${list.id}\n`);
    expect(brief).toContain(`see the picture\n  with the file screen.png; get it with: tjorch turn fetch ${shot.id}\n`);
    expect(await (await api.attachment(shot.id)).text()).toBe("what the screen shows");
    expect((await api.task(task.id)).attachments.map((a) => a.name)).toEqual(["Checkliste.pdf", "screen.png"]);
  });

  it("are served so that nothing in them runs in the browser", async () => {
    const { api, create } = await start();
    const { attachment } = await api.attach(create("t").id, { name: 'x".html', mediaType: "text/html", data: new Blob(["<script>1</script>"]) });
    const res = await fetch(`${server!.url}/api/v1/attachments/${attachment.id}`, { headers: { authorization: `Bearer ${server!.operatorToken}` } });
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; /);
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(attachment.name).toBe("x_.html");
    for (const file of [{ name: "..", data: new Blob(["x"]) }, { name: "", data: new Blob(["x"]) }, { name: "a", data: new Blob([]) }]) await expect(api.attach(attachment.taskId!, file)).rejects.toMatchObject({ status: 400 });
  });
});

describe("evidence", () => {
  it("backs a question with data every client can show, and stays out of the lists", async () => {
    const { api, engine, create, turn } = await start();
    const task = create("t");
    const evidence = {
      reasoning: "Version 2 computes November to the cent.",
      checks: [{ name: "Tests", state: "ok" as const, note: "231 green" }],
      comparison: { title: "November", columns: ["", "Version 1", "Version 2"], rows: [["Invoices", "1.284", "1.284"]] },
      files: [{ path: "src/run.ts", added: 12, removed: 4, diff: "@@ -1 +1 @@\n-a\n+b" }],
    };
    turn(task.id, { kind: "ask", decision: { title: "Switch on?", background: "Why now.", evidence } });
    expect((await api.decision(1)).decision.evidence).toEqual({ ...evidence, attachments: [] });
    expect((await api.decisions()).items[0]).toMatchObject({ hasEvidence: true });
    expect((await api.decisions()).items[0]).not.toHaveProperty("evidence");
    expect(JSON.stringify([engine.events({ limit: 100 }), engine.one("select * from turns")])).not.toContain("231 green"); // it is stored once
  });

  it("that no client could show is refused", async () => {
    const { engine, home, create } = await start();
    const c = engine.claim(create("t").id, { adapter: "generic", account: "a", cwd: home })!;
    const ask = (evidence: object) => () => endWith(engine, c.turn.id, { kind: "ask", notes: "n", decision: { title: "q?", background: "Why now.", evidence } });
    expect(ask({ checks: [{ name: "Tests", state: "green" }] })).toThrow(/state of a check/);
    expect(ask({ comparison: { title: "t", columns: ["a", "b"], rows: [["1"]] } })).toThrow(/one cell per column/);
    expect(ask({ files: "src" })).toThrow(/must be a list/);
    expect(ask({ reasoning: "x".repeat(500_000) })).toThrow(/larger than 400 KB/);
  });
});

describe("housekeeping", () => {
  it("removes output and attachments some time after the end of their task, and nothing else", async () => {
    const { engine, home } = await start();
    const turns = join(home, "turns");
    const [old, fresh, open] = await Promise.all(["old", "fresh", "open"].map(async (goal) => {
      const task = engine.createTask({ goal, agent: "a", writes: [] }, jo);
      const turn = engine.claim(task.id, { adapter: "a", account: "a", cwd: "/" })!.turn;
      writeFileSync(join(turns, `${turn.id}.jsonl`), "{}\n");
      const attachment = engine.attachments.add(task.id, { name: "a.txt", content: await engine.attachments.receive(new Blob([goal]).stream()) }, jo);
      engine.endTurn(turn.id, { exit: "stopped" });
      if (goal !== "open") engine.close(task.id, null, jo);
      return { task, output: join(turns, `${turn.id}.jsonl`), attachment, there: () => [existsSync(join(turns, `${turn.id}.jsonl`)), engine.attachments.exists(attachment)] };
    }));
    writeFileSync(join(turns, "notes.txt"), "somebody's own");
    engine.run("update tasks set finished_at = '2020-01-01T00:00:00.000Z' where id = ?", old!.task.id);
    await forgetFiles(engine, turns, 30);
    expect([old!.there(), fresh!.there(), open!.there()]).toEqual([[false, false], [true, true], [true, true]]);
    expect(existsSync(join(turns, "notes.txt"))).toBe(true);
    expect(engine.attachments.of(old!.task.id)).toEqual([old!.attachment]); // that there was one can still be read
  });

  it("forgets request keys after a month", async () => {
    const { engine } = await start();
    engine.run("insert into receipts values ('person:jo', 'old', 'f', 'null', '2020-01-01T00:00:00Z')");
    engine.once(jo, "new", "r", () => 1);
    engine.prune();
    expect(engine.all("select request_id from receipts")).toMatchObject([{ request_id: "new" }]);
    void service;
  });

  it("forgets what happened with a task some time after its end, however old it is, and nothing of an open one", async () => {
    const { engine, create } = await start();
    const [open, fresh, old] = [create("open").id, create("fresh").id, create("old").id];
    engine.close(fresh, null, jo);
    engine.close(old, null, jo);
    engine.run("update tasks set finished_at = '2020-01-02T00:00:00.000Z' where id = ?", old);
    engine.run("update events set at = '2020-01-01T00:00:00.000Z'");
    const left = () => [open, fresh, old, null].map((id) => Number(engine.one("select count(*) n from events where task_id is ?", id)!.n) > 0);
    expect(left()).toEqual([true, true, true, true]);
    while (engine.forgetEvents(365));
    expect(left()).toEqual([true, true, false, false]);
  });
});
