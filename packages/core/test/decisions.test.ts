import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTask, directoryDocks, spaceAt } from "./docks.js";
import { Automations, Checks, Engine, gitCommitCheck, openDb, renderBrief, type EndTurn } from "../src/index.js";
import { ci, jo, kim, setup } from "./helpers.js";

const ask = (question = "Merge now?", extra: object = {}): EndTurn => ({
  kind: "ask",
  decision: { title: question.replace(/\??$/, "?"), background: "Why now.", options: [{ label: "Merge", effect: "It happens.", recommended: true }, { label: "Wait for review", effect: "It happens." }], ...extra },
});

/** A setup in which a task per question waits for its answer. */
function asked(questions: Array<[string, object?]>, options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  const decisions = questions.map(([question, extra], i) => {
    const task = s.create(question, { directory: `w${i}` });
    s.turn(task.id, ask(question, extra));
    return s.engine.activeDecision(task.id)!;
  });
  return { ...s, decisions, state: (i: number) => s.engine.getTask(decisions[i]!.taskId).state, brief: (i: number) => renderBrief(s.engine.briefs.of(s.claim(decisions[i]!.taskId).turn.id)) };
}

describe("questions", () => {
  it("are structured data, addressed to the person the task works for", () => {
    const { engine, create, turn } = setup();
    const task = create("t", { person: "kim" });
    turn(task.id, ask("Merge now?", { background: "The change has waited since Monday.", details: "CI is green" }));
    expect(engine.openDecisions()).toEqual([
      {
        id: 1,
        taskId: task.id,
        person: "kim",
        state: "open",
        title: "Merge now?",
        background: "The change has waited since Monday.",
        details: "CI is green",
        options: [{ id: "1", label: "Merge", effect: "It happens.", recommended: true }, { id: "2", label: "Wait for review", effect: "It happens.", recommended: false }],
        evidence: null,
        premise: null,
        until: expect.any(String),
        revision: 1,
        changed: null,
        earlier: null,
        snooze: null,
        answer: null,
        askedAt: expect.any(String),
        closedAt: null,
      },
    ]);
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "decision", decisionId: 1, reason: "Merge now?" });
  });

  it("need exactly one recommended option among two or more, a risk with a text, and a check that exists as premise", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    const set = (decision: object) => () => engine.endWith(c.turn.id, c.token, { notes: "n", kind: "ask", decision } as EndTurn);
    expect(set({ title: "q?", background: "Why now.", options: [{ label: "a", effect: "It happens." }, { label: "b", effect: "It happens." }] })).toThrow(/exactly one option as recommended/);
    expect(set({ title: "q?", background: "Why now.", options: [{ label: "a", effect: "It happens.", recommended: true }, { label: "b", effect: "It happens.", recommended: true }] })).toThrow(/exactly one/);
    expect(set({ title: "q?", background: "Why now.", options: [{ label: "a", effect: "It happens.", recommended: true }] })).toThrow(/at least two/);
    expect(set({ title: "q?", background: "Why now.", options: [{ label: "Yes", effect: "It happens.", recommended: true }, { label: "yes", effect: "It happens." }] })).toThrow(/must differ/);
    expect(set({ title: "q?", background: "Why now.", premise: { name: "nobody:has-this" } })).toThrow(/no plugin provides a check/);
    expect(set({ title: "q?", background: "Why now.", until: "2020-01-01T00:00:00Z" })).toThrow(/in the past/);
    expect(set({ title: " ", background: "Why now." })).toThrow(/needs a title/);
    set({ title: "Is free text fine?", background: "Why now." })();
  });

  it("can be changed, or handed to somebody else, while they have no answer", () => {
    const { engine, decisions } = asked([["Merge now?"]]);
    for (const until of ["tomorrow", "2020-01-01T00:00:00Z"]) expect(() => engine.decisions.revise(decisions[0]!.id, { until }, jo)).toThrow(/is not an ISO time|is in the past/);
    const revised = engine.decisions.revise(decisions[0]!.id, { title: "Merge after the freeze?", person: "kim" }, jo);
    expect(revised).toMatchObject({ title: "Merge after the freeze?", person: "kim", revision: 2, options: decisions[0]!.options });
    engine.decisions.answer([{ decision: revised.id, revision: 2, option: "1" }], kim);
    expect(() => engine.decisions.revise(revised.id, { title: "again?" }, ci)).toThrow(/no longer open/);
  });

  it("go back to the agent when nobody has answered in time: nothing was decided", () => {
    const { engine, decisions, state, brief, clock } = asked([["Merge now?"]], { personWaitHours: 48 });
    clock.advance(47 * 3_600_000);
    engine.tick();
    expect(state(0)).toBe("waiting");
    clock.advance(3_600_000);
    engine.tick();
    expect(engine.getDecision(decisions[0]!.id)).toMatchObject({ state: "withdrawn", answer: null });
    expect(brief(0)).toContain("so nothing has been decided: Merge now?");
  });

  it("show what was said when the same was asked before, by the task or another one of its automation", () => {
    const { engine, create, turn } = setup();
    const automations = new Automations(engine);
    const [a, b] = ["a", "b"].map((title) => automations.create({ title, goal: "g", agent: "fake", writes: [], schedule: "0 8 * * *" }, jo).id);
    const of = (automationId?: number) => createTask(engine, { goal: "g", writes: [], automationId }, jo).id;
    const asks = (task: number, title = "Restart the server?") => (turn(task, ask(title)), engine.activeDecision(task)!);
    const [first, second, other, alone] = [of(a), of(a), of(b), of()];
    const { id } = asks(first);
    expect(engine.getDecision(id).earlier).toBeNull();
    engine.decisions.answer([{ decision: id, revision: 1, option: "1", text: "but at night" }], jo);
    const earlier = { decision: id, by: jo, at: engine.getDecision(id).answer!.at, answer: "Merge — but at night" };
    expect(asks(first, "restart the server?").earlier).toEqual(earlier);
    expect(asks(second).earlier).toEqual(earlier);
    expect(asks(other).earlier).toBeNull();
    expect(asks(alone).earlier).toBeNull();
  });

  it("are never answered by a plain message or a resume", () => {
    const { engine, decisions, state } = asked([["Merge now?"]]);
    engine.message(decisions[0]!.taskId, "merge it", jo);
    expect(state(0)).toBe("waiting");
    expect(engine.getDecision(decisions[0]!.id).answer).toBeNull();
    expect(() => engine.resume(decisions[0]!.taskId, jo)).toThrow(/answer it/);
  });
});

describe("who decides", () => {
  it("is the person the question is addressed to, not another one and not a program", () => {
    const { engine, decisions, state } = asked([["Merge now?"]], { operator: "ann" });
    const { id } = decisions[0]!;
    const ann = { kind: "person", id: "ann" } as const;
    for (const by of [kim, ci, ann, { kind: "agent", id: "1" } as const]) {
      expect(() => engine.decisions.answer([{ decision: id, revision: 1, option: "1" }], by)).toThrow(/addressed to jo, who alone/);
      expect(() => engine.decisions.answer([{ decision: id, revision: 1, reject: true }], by)).toThrow(/addressed to jo/);
      expect(() => engine.decisions.snooze([id], { until: "2027-01-01T00:00:00Z" }, by)).toThrow(/addressed to jo/);
    }
    engine.decisions.snooze([id], { until: "2027-01-01T00:00:00Z" }, jo);
    expect(() => engine.decisions.unsnooze(id, kim, "now")).toThrow(/addressed to jo/);
    expect(() => engine.decisions.revise(id, { details: "nothing much" }, kim)).toThrow(/addressed to jo/);
    expect(() => engine.decisions.revise(id, { person: "kim" }, kim)).toThrow(/addressed to jo/);
    expect(() => engine.decisions.revise(id, { person: "kim" }, ci)).toThrow(/addressed to jo/); // a program may say that things have moved on, not who decides
    // The operator can hand it over when jo is away, and only that.
    expect(() => engine.decisions.revise(id, { person: "kim", details: "nothing much" }, ann)).toThrow(/addressed to jo/);
    expect(engine.decisions.revise(id, { person: "kim" }, ann)).toMatchObject({ person: "kim", revision: 2 });
    expect(() => engine.decisions.answer([{ decision: id, revision: 2, option: "1" }], jo)).toThrow(/addressed to kim/);
    engine.decisions.answer([{ decision: id, revision: 2, option: "1" }], kim);
    expect(state(0)).toBe("queued");
  });

  it("is a person also where a task waits for one without a question", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, { kind: "stuck", reason: "no access" });
    expect(() => engine.resume(task.id, ci)).toThrow(/only a person/);
    expect(() => engine.restart(task.id, ci)).toThrow(/only a person/);
    engine.message(task.id, "the build is red", ci);
    expect(engine.getTask(task.id).state).toBe("waiting"); // it will be read, but it is no go-ahead
    const mine = engine.message(task.id, "you have access now", jo, { holdSeconds: 60 });
    expect(() => engine.cancelMessage(mine.id, kim)).toThrow(/from jo, who alone/);
    engine.message(task.id, "you have access now", jo);
    expect(engine.getTask(task.id).state).toBe("queued");
    engine.close(task.id, "not needed", jo);
    expect(() => engine.reopen(task.id, "but it is", ci)).toThrow(/only a person/);
  });
});

describe("answers", () => {
  it("come many in one call with a result each, and wake each task in the same transaction", () => {
    const { engine, decisions, state } = asked([["a"], ["b"], ["c"], ["d"]]);
    const [a, b, c, d] = decisions.map((x) => x.id);
    engine.decisions.answer([{ decision: c!, revision: 1, option: "1" }], jo); // answered earlier
    engine.decisions.revise(d!, { details: "now deploys to staging only" }, ci); // changed after it was shown
    const results = engine.decisions.answer(
      [
        { decision: a!, revision: 1, option: "2", text: "after lunch" },
        { decision: b!, revision: 1, text: "do neither" },
        { decision: c!, revision: 1, option: "2" },
        { decision: d!, revision: 1, option: "1" },
      ],
      jo,
    );
    expect(results.map((r) => r.result)).toEqual(["answered", "answered", "already_answered", "changed"]);
    expect(results[3]!.current).toMatchObject({ revision: 2, details: "now deploys to staging only" });
    expect([0, 1, 2, 3].map(state)).toEqual(["queued", "queued", "queued", "waiting"]);
    expect(engine.getDecision(c!)).toMatchObject({ answer: { option: "1", by: jo }, title: "c?", state: "answered" }); // the first answer stands
    expect(engine.getDecision(a!).answer).toMatchObject({ option: "2", text: "after lunch", by: jo });
  });

  it("are refused as a whole when one of them is malformed", () => {
    const { engine, decisions, state } = asked([["a"]]);
    const { id } = decisions[0]!;
    const answer = (...items: object[]) => () => engine.decisions.answer([{ decision: id, revision: 1, option: "1" }, ...items] as never, jo);
    expect(answer({ decision: id + 99, revision: 1, text: "x" })).toThrow(/does not exist/);
    expect(answer({ decision: id, revision: 1, option: "nope" })).toThrow(/no option "nope"/);
    expect(answer({ decision: id, revision: 1 })).toThrow(/needs an option, a text or a rejection/);
    expect(answer({ decision: id, revision: 1, option: "1", reject: true })).toThrow(/chooses no option/);
    expect(() => engine.decisions.answer([{ decision: id, revision: 1, option: "1" }], jo, 100_000)).toThrow(/between 0 and 300/);
    expect(state(0)).toBe("waiting");
  });

  it("reach the agent together with its question", () => {
    const { engine, decisions, brief } = asked([["Merge now?"]]);
    engine.decisions.answer([{ decision: decisions[0]!.id, revision: 1, option: "2", text: "ask Kim first" }], jo);
    expect(brief(0)).toContain("jo answered your question.\nQuestion: Merge now?\nAnswer: Wait for review — ask Kim first");
  });
});

describe("the hold of an answer", () => {
  it("keeps the task waiting until it is over; until then the answers can be taken back, several in one call", () => {
    const { engine, decisions, state, clock } = asked([["a"], ["b"]], { holdSeconds: 8 });
    const ids = decisions.map((d) => d.id);
    const give = (revision = 1) => engine.decisions.answer(ids.map((decision) => ({ decision, revision, option: "1" })), jo);
    const back = (by = jo, revision = 1) => engine.decisions.takeBack(ids.map((decision) => ({ decision, revision })), by).map((r) => r.result);
    expect(give().map((r) => r.current.state)).toEqual(["held", "held"]);
    engine.tick();
    expect(state(0)).toBe("waiting");
    expect(() => back(kim)).toThrow(/who alone can take that back/);
    expect(back()).toEqual(["taken_back", "taken_back"]);
    expect(back()).toEqual(["not_answered", "not_answered"]);
    clock.advance(20_000);
    engine.tick();
    expect(state(0)).toBe("waiting"); // the old answer has no effect any more
    give(2);
    clock.advance(8_000);
    engine.tick();
    expect([0, 1].map(state)).toEqual(["queued", "queued"]);
    expect(back(jo, 2)).toEqual(["too_late", "too_late"]);
  });

  it("belongs to one answer: what comes late from a second window touches neither a newer answer nor an open question", () => {
    const { engine, decisions } = asked([["Merge now?"]], { holdSeconds: 60 });
    const { id } = decisions[0]!;
    const give = (revision: number, option: string) => engine.decisions.answer([{ decision: id, revision, option }], jo)[0]!.result;
    const back = (revision: number) => engine.decisions.takeBack([{ decision: id, revision }], jo)[0]!.result;
    expect(give(1, "1")).toBe("answered");
    expect(back(1)).toBe("taken_back");
    expect(give(1, "1")).toBe("changed"); // sent before the take-back, arrived after it
    expect(engine.getDecision(id)).toMatchObject({ state: "open", revision: 2 });
    expect(give(2, "2")).toBe("answered");
    expect(back(1)).toBe("changed");
    expect(engine.getDecision(id)).toMatchObject({ state: "held", answer: { option: "2" } });
  });

  it("keeps what a check said about the premise of one answer from the next one, also within one millisecond", () => {
    let t = Date.parse("2026-01-01T00:00:00Z");
    const engine = new Engine(openDb(":memory:"), { docks: directoryDocks(), holdSeconds: 0, now: () => new Date(t) });
    engine.checkProblem = () => null;
    const task = createTask(engine, { goal: "g", agent: "a", space: spaceAt(engine, tmpdir()), writes: [] }, jo);
    const { turn, token } = engine.claim(task.id, { adapter: "fake", account: "acc", cwd: "/" })!;
    engine.endWith(turn.id, token, { ...ask("Merge?", { premise: { name: "test:head" } }), notes: "n" } as EndTurn);
    engine.endTurn(turn.id, { exit: "ok" });
    const give = (revision: number) => engine.decisions.answer([{ decision: 1, revision, option: "1" }], jo);
    give(1);
    const [first] = engine.decisions.duePremises();
    // Four tries fail; the fifth would give the question back. None of that is the second answer's fault.
    for (let i = 0; i < 4; i++) engine.decisions.recordPremise(first!, { done: false, error: "no network" });
    engine.decisions.takeBack([{ decision: 1, revision: 1 }], jo);
    give(2);
    engine.decisions.recordPremise(first!, { done: true });
    expect(engine.getDecision(1).state).toBe("held");
    engine.decisions.recordPremise(engine.decisions.duePremises()[0]!, { done: false, error: "no network" });
    expect(engine.getDecision(1).state).toBe("held");
  });

  it("is chosen by the client and survives a restart, because it is stored", () => {
    const { engine, decisions, state, clock } = asked([["a"]], { holdSeconds: 8 });
    const { answer } = engine.decisions.answer([{ decision: decisions[0]!.id, revision: 1, option: "1" }], jo, 120)[0]!.current;
    expect(Date.parse(answer!.effectiveAt) - Date.parse(answer!.at)).toBe(120_000);
    clock.advance(60_000);
    engine.tick();
    expect(state(0)).toBe("waiting");
    clock.advance(60_000);
    engine.recover(), engine.tick();
    expect(state(0)).toBe("queued");
  });
});

describe("a rejection", () => {
  it("closes the task: it is not done, and whoever waits for it is told so", () => {
    const { engine, create, turn, claim, decisions } = asked([["Switch on version 2?"]]);
    const { id, taskId } = decisions[0]!;
    const waiter = create("dunning run on version 2", { directory: "other" });
    turn(waiter.id, { kind: "wait", reason: "version 2 is on", forTask: taskId });
    engine.decisions.answer([{ decision: id, revision: 1, reject: true, text: "not this year" }], jo);
    expect(engine.getTask(taskId)).toMatchObject({ state: "closed", result: null, closed: { cause: "rejected", by: jo, reason: "not this year" } });
    expect(engine.getTask(waiter.id).state).toBe("queued");
    const brief = renderBrief(engine.briefs.of(claim(waiter.id).turn.id));
    expect(brief).toContain("What you waited for cannot finish by itself. You waited: version 2 is on");
    expect(brief).toContain(`- task ${taskId} was rejected: not this year`);
    expect(brief).not.toContain("What you waited for is done");
  });
});

describe("a premise", () => {
  /** A question that only makes sense while the branch is at commit abc. */
  function withPremise() {
    const s = asked([["Merge now?", { premise: { name: "test:commit", args: { sha: "abc" } } }]]);
    const checks = new Checks(s.engine, { intervalSeconds: 0 });
    let head = "abc";
    let down = false;
    checks.register("test:commit", {
      spaces: "*",
      poll: async ({ sha }) => {
        if (down) throw new Error("github is down");
        return { done: sha === head, evidence: { head } };
      },
    });
    const { id, taskId } = s.decisions[0]!;
    return { ...s, id, taskId, answer: () => s.engine.decisions.answer([{ decision: id, revision: s.engine.getDecision(id).revision, option: "1" }], jo), poll: async () => (checks.poll(), await checks.idle()), push: () => (head = "def"), fail: (on: boolean) => (down = on) };
  }

  it("is checked at the moment the answer takes effect; if it holds, the answer goes out with the evidence", async () => {
    const s = withPremise();
    expect(s.answer()[0]).toMatchObject({ result: "answered", current: { state: "held" } });
    await s.poll();
    expect(s.engine.getDecision(s.id).state).toBe("answered");
    expect(s.engine.events().find((e) => e.kind === "decision.answered")!.payload).toMatchObject({ evidence: { head: "abc" } });
  });

  it("that no longer holds sends nothing: the question comes back as changed, with what was found", async () => {
    const s = withPremise();
    s.answer();
    s.push();
    await s.poll();
    expect(s.engine.getTask(s.taskId).state).toBe("waiting");
    expect(s.engine.getDecision(s.id)).toMatchObject({ state: "open", revision: 2, answer: null, changed: { evidence: { head: "def" }, answer: { option: "1", by: jo } } });
    expect(s.engine.decisions.answer([{ decision: s.id, revision: 1, option: "1" }], jo)[0]!.result).toBe("changed");
  });

  it("that cannot be checked is tried again, and after five tries the question comes back", async () => {
    const s = withPremise();
    s.fail(true);
    s.answer();
    for (let i = 0; i < 4; i++) await s.poll();
    expect(s.engine.getDecision(s.id).state).toBe("held"); // a failing check says nothing about the premise
    s.fail(false);
    await s.poll();
    expect(s.engine.getDecision(s.id).state).toBe("answered");
    const other = withPremise();
    other.fail(true);
    other.answer();
    for (let i = 0; i < 5; i++) await other.poll();
    expect(other.engine.getDecision(other.id)).toMatchObject({ state: "open", changed: { evidence: { error: "github is down" } } });
  });
});

describe("the check git:commit", () => {
  it("is true while a branch is at the commit the question was about", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tjorch-git-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main"), git("commit", "-q", "--allow-empty", "-m", "one");
    const commit = git("rev-parse", "HEAD");
    const args = { directory: repo, ref: "main", commit: commit.slice(0, 10) };
    expect(await gitCommitCheck.poll(args)).toEqual({ done: true, evidence: { ref: "main", commit } });
    git("commit", "-q", "--allow-empty", "-m", "two");
    expect(await gitCommitCheck.poll(args)).toMatchObject({ done: false, evidence: { commit: git("rev-parse", "HEAD") } });
    await expect(gitCommitCheck.poll({ ...args, ref: "gone" })).rejects.toThrow();
    expect(() => gitCommitCheck.validate!({ ...args, commit: "" })).toThrow(/needs directory, ref and commit/);
  });
});

describe("putting a question off", () => {
  it("brings it back at the time, with the reason shown until then", () => {
    const { engine, decisions, later, clock } = asked([["a"], ["b"]]);
    const until = later(3_600_000);
    engine.decisions.snooze(decisions.map((d) => d.id), { until, reason: "after the backup" }, jo);
    expect(engine.getDecision(1)).toMatchObject({ state: "snoozed", snooze: { until, reason: "after the backup", by: jo } });
    engine.tick();
    expect(engine.getDecision(2).state).toBe("snoozed");
    clock.advance(3_600_000);
    engine.tick();
    expect(decisions.map((d) => engine.getDecision(d.id).state)).toEqual(["open", "open"]);
    expect(engine.events({ limit: 100 }).filter((e) => e.kind === "decision.returned")).toHaveLength(2);
  });

  it("brings it back when a task is finished, or needs a person itself, or when a check is true", async () => {
    const { engine, decisions, create, turn } = asked([["a"], ["b"], ["c"]]);
    const [good, bad] = [create("good", { directory: "g" }), create("bad", { directory: "b" })];
    engine.decisions.snooze([1], { forTask: good.id }, jo);
    engine.decisions.snooze([2], { forTask: bad.id }, jo);
    const checks = new Checks(engine);
    checks.register("test:deploy", { spaces: "*", poll: async () => ({ done: true }) });
    engine.decisions.snooze([3], { check: { name: "test:deploy" } }, jo);
    expect(decisions.map((d) => engine.getDecision(d.id).snooze!.reason)).toEqual([`until task ${good.id} is finished`, `until task ${bad.id} is finished`, "until test:deploy is true"]);
    turn(good.id, { kind: "done", result: "ok" });
    turn(bad.id, { kind: "stuck", reason: "no access" });
    engine.tick();
    checks.poll();
    await checks.idle();
    expect([1, 2, 3].map((id) => engine.getDecision(id).state)).toEqual(["open", "open", "open"]);
  });

  it("ends with an answer or by hand, moves the deadline along, and is for people only", () => {
    const { engine, clock, later } = asked([["a"], ["b"]], { personWaitHours: 1 });
    expect(() => engine.decisions.snooze([1], { until: later(1000) }, ci)).toThrow(/addressed to jo, who alone/);
    expect(() => engine.decisions.snooze([1], {}, jo)).toThrow(/a time, a task or a check/);
    engine.decisions.snooze([1, 2], { until: later(3 * 3_600_000) }, jo);
    engine.decisions.answer([{ decision: 1, revision: 1, option: "1" }], jo);
    expect(engine.getDecision(1)).toMatchObject({ state: "answered", snooze: null });
    clock.advance(2 * 3_600_000); // later than the question would have waited for an answer
    engine.tick();
    expect(engine.getDecision(2).state).toBe("snoozed");
    expect(engine.decisions.unsnooze(2, jo, "now").state).toBe("open");
  });
});
