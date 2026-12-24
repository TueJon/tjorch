// Which machines may be runners of a server: a person vouches for one with a code, from then on its key is what counts, until somebody revokes it.
import { describe, expect, it } from "vitest";
import { Accounts, AgentCalls, newKey, Pairing, PROTOCOL, renderBrief, Runners, signed, type End, type NewRunner, type ToRunner } from "@tjorch/core";
import { ci, jo, kim, setup } from "./helpers.js";

const HOSTS = ["tjorch.example.com", "127.0.0.1:7420"];
const MINUTE = 60_000;

/** A server without a runner of its own, unless `builtIn`. */
function server({ builtIn = false } = {}) {
  const world = setup();
  const { engine } = world;
  const calls = new AgentCalls(engine, { full: () => null, log: () => {} });
  const runners = new Runners(engine, new Accounts(engine), calls, () => {});
  const pairing = new Pairing(engine, runners, builtIn);
  const invite = (what: { name?: string; replaces?: string } = {}) => pairing.invite(what, jo).code;
  /** A machine with tables of its own, which has never been paired. */
  const machine = (id: string, more: Partial<NewRunner> = {}) => {
    const key = newKey();
    const itself: NewRunner = { id, key: key.public, name: null, host: `${id}.local`, rev: 0, boots: [], ...more };
    /** Connects as it says it is, signs for `host`, and gives the answer of the server with the line itself. */
    const connect = async ({ runner = id, host = HOSTS[0]!, by = key, boot = "boot", rev = 0, boots = [] as NewRunner["boots"], ahead = 0 } = {}) => {
      const sent: ToRunner[] = [];
      const closed: string[] = [];
      let on: Parameters<End<ToRunner>["open"]>[0];
      runners.accept({ send: (message) => void sent.push(message), close: (why) => void (closed.push(why), on.closed(why)), open: (listeners) => void (on = listeners) }, HOSTS);
      const { nonce } = sent[0] as { nonce: string };
      const say = (frame: object) => (on.message(JSON.stringify(frame)), new Promise((resolve) => setImmediate(resolve)));
      await say({ type: "hello", protocol: PROTOCOL, build: "1.2.3", runner, signature: signed(by, { host, nonce, runner }), boot, now: engine.now().getTime() + ahead, rev, boots, tasks: [] });
      return { answer: sent[1] as Extract<ToRunner, { type: "welcome" | "refused" }>, sent, closed, say, cut: () => on.closed("cut") };
    };
    return { itself, key, connect, pair: (code = invite()) => pairing.pair(code, itself) };
  };
  return { ...world, runners, pairing, invite, machine, first: engine.firstRunner(), events: (kind: string) => engine.all("select payload from events where kind = ? order by id", kind).map(({ payload }) => JSON.parse(payload as string)) };
}
const refusal = (why: string) => ({ type: "refused", why, text: expect.any(String) });

describe("a code for a machine", () => {
  it("is given by a person only, works for ten minutes, and is not in the database", () => {
    const { pairing, engine, clock, machine } = server();
    expect(() => pairing.invite({}, ci)).toThrow(/person/);
    const { code, until } = pairing.invite({ name: "laptop" }, jo);
    expect(code).toMatch(/^([A-HJ-NP-Z2-9]{4}-){4}[A-HJ-NP-Z2-9]{4}$/);
    expect(JSON.stringify(engine.all("select * from runner_invites"))).not.toContain(code);
    expect(pairing.invited(code)).toEqual({ name: "laptop", replaces: null, until });
    expect(pairing.invited(` ${code.toLowerCase().replaceAll("-", " ")}`)).toMatchObject({ name: "laptop" });
    clock.advance(10 * MINUTE);
    expect(() => pairing.invited(code)).toThrow(/wrong, has been used, or is older than ten minutes/);
    expect(() => machine("a").pair(code)).toThrow(/older than ten minutes/);
    expect(pairing.list()).toEqual([]);
  });

  it("is good for one machine, which hears the same again when the answer was lost", () => {
    const { pairing, invite, machine, events } = server();
    const code = invite();
    const one = machine("a");
    const paired = one.pair(code);
    expect(one.pair(code)).toEqual(paired);
    expect(() => machine("b").pair(code)).toThrow(/has been used/);
    expect(() => pairing.invited(code)).toThrow(/has been used/);
    expect(events("runner.paired")).toEqual([{ runner: paired.id, name: "a.local", anew: false }]);
  });

  it("of an invitation that a person gave earlier does not disturb another", () => {
    const { invite, machine, pairing } = server();
    const [one, other] = [invite({ name: "one" }), invite({ name: "other" })];
    machine("b").pair(other);
    machine("a").pair(one);
    expect(pairing.list().map(({ name }) => name).sort()).toEqual(["one", "other"]);
  });
});

describe("a machine that is paired", () => {
  it("is let in by its key alone, signed for this server and this connection", async () => {
    const { machine, first, pairing } = server();
    const one = machine("a");
    expect((await one.connect()).answer).toEqual(refusal("unknown"));
    const { id } = one.pair();
    expect(id).toBe(first);
    const as = { runner: id };
    expect((await one.connect({ ...as, by: newKey() })).answer).toEqual(refusal("unknown"));
    expect((await one.connect({ ...as, host: "evil.example.com" })).answer).toEqual(refusal("unknown"));
    expect(pairing.list()).toMatchObject([{ connected: false, seenAt: null, refused: null }]);
    expect((await one.connect({ ...as, host: HOSTS[1]! })).answer).toMatchObject({ type: "welcome", have: 0 });
    expect(pairing.list()).toEqual([{ id, name: "a.local", builtIn: false, connected: true, clockMs: expect.any(Number), seenAt: expect.any(String), pairedAt: expect.any(String), revokedAt: null, refused: null }]);
  });

  it("takes the place of the runner that a server without one has, and the next ones get a place of their own", () => {
    const { machine, first, engine, create } = server();
    const { id: task } = create();
    expect(machine("a").pair().id).toBe(first);
    expect(engine.ownRunner()).toBeNull();
    expect(machine("b").pair().id).toBe("b");
    expect(engine.firstRunner()).toBe(first);
    expect(engine.runnerOf(engine.getTask(task).space)).toBe(first);
  });

  it("gets a place of its own where the server has a runner itself, which is listed as part of it", () => {
    const { machine, first, pairing } = server({ builtIn: true });
    expect(machine("a").pair().id).toBe("a");
    expect(pairing.list()).toMatchObject([{ id: first, builtIn: true, pairedAt: null }, { id: "a", builtIn: false }]);
    expect(() => machine("c", { id: first }).pair()).toThrow(/copy of those of the server itself/);
    expect(() => pairing.invite({ replaces: first }, jo)).toThrow(/part of this server/);
    expect(() => pairing.revoke(first, jo)).toThrow(/part of this server/);
  });

  it("is named by itself, by the invitation, or after its machine, and never like another", () => {
    const { machine, invite, pairing } = server();
    expect(machine("a", { name: "tower" }).pair(invite({ name: "laptop" })).name).toBe("tower");
    expect(machine("b").pair(invite({ name: "laptop" })).name).toBe("laptop");
    expect(machine("c").pair().name).toBe("c.local");
    expect(() => invite({ name: "laptop" })).toThrow(/there is a runner "laptop" already/);
    const code = invite();
    expect(() => machine("d", { host: "laptop" }).pair(code)).toThrow(/choose another name with --name/);
    expect(machine("d", { host: "laptop", name: "desk" }).pair(code).name).toBe("desk");
    pairing.revoke("laptop", jo);
    expect(machine("e", { name: "laptop" }).pair().name).toBe("laptop");
  });

  it("and has worked for another server is refused, for nobody here knows what it still has of that", () => {
    const { machine, pairing } = server();
    expect(() => machine("a", { rev: 7, boots: [["x", 1]] }).pair()).toThrow(/worked as the runner of another server/);
    expect(pairing.list()).toEqual([]);
  });
});

describe("a machine that is paired again", () => {
  const LOST = "jo has replaced the machine on which its agent ran";
  /** A runner with an open turn, a session that could be resumed, and what it has said of itself. */
  const withWork = async (options?: { builtIn?: boolean }) => {
    const world = server(options);
    const { engine, machine, create, again, claim } = world;
    const old = machine("a");
    const { id } = old.pair();
    const resting = create("resting", { directory: "one" }).id;
    const working = create("working", { directory: "two" }).id;
    again(resting);
    const { turn } = claim(working);
    engine.run("update turns set runner_id = ?", id);
    engine.run("update sessions set runner_id = ?", id);
    engine.run("update runners set rev = 5, boot = 'boot', machine = '{}' where id = ?", id);
    engine.run("insert into quotas (runner_id, account, window, used, seen_at) values (?, 'acc', '5h', 0.5, ?)", id, engine.stamp());
    const state = () => ({
      turn: engine.getTurn(turn.id).diagnostic,
      sessions: engine.all("select native_id from sessions order by id").map((row) => row.native_id),
      quotas: engine.all("select 1 from quotas").length,
      ...engine.one("select rev, machine from runners where id = ?", id),
    });
    return { ...world, old, id, resting, working, state };
  };

  it("and has all records goes on as before, with its new key", async () => {
    const { machine, id, state, old, events, pairing } = await withWork();
    const before = state();
    const same = machine(id, { rev: 6, boots: [["boot", 1]] });
    expect(same.pair()).toEqual({ id, name: "a.local" });
    expect(state()).toEqual(before);
    expect(before).toMatchObject({ turn: null, rev: 5, quotas: 1 });
    expect(events("runner.paired").at(-1)).toMatchObject({ anew: false });
    expect((await old.connect({ runner: id, rev: 6, boots: [["boot", 1]] })).answer).toEqual(refusal("unknown"));
    expect((await same.connect({ rev: 6, boots: [["boot", 1]] })).answer).toMatchObject({ type: "welcome", have: 5 });
    expect(pairing.list()).toHaveLength(1);
  });

  it("and lacks records begins anew: open turns are given up, no session is resumed, and agents hear of it", async () => {
    const { machine, id, state, resting, working, engine, events, claim } = await withWork();
    const back = machine(id, { rev: 3, boots: [["boot", 1]] });
    back.pair();
    expect(state()).toEqual({ turn: LOST, sessions: [null, null], quotas: 0, rev: 0, machine: null });
    expect(events("runner.paired").at(-1)).toEqual({ runner: id, name: "a.local", anew: true });
    expect(engine.getTask(working).state).toBe("waiting");
    expect((await back.connect({ rev: 3, boots: [["boot", 1]] })).answer).toMatchObject({ type: "welcome", have: 0 });
    const next = claim(resting);
    expect(next.turn.mode).toBe("fresh");
    expect(engine.briefs.of(next.turn.id).replaced).toBe(true);
    expect(renderBrief(engine.briefs.of(next.turn.id), [])).toContain("The machine you worked on has been replaced since, or was brought back from an older copy.");
    engine.endTurn(next.turn.id, { exit: "ok" });
    expect(engine.briefs.of(claim(resting).turn.id).replaced).toBe(false);
  });

  it("as the replacement of one whose disk is gone takes over its place and its name", async () => {
    const { machine, id, state, invite, pairing, old } = await withWork();
    expect(() => invite({ replaces: "nobody" })).toThrow(/there is no runner "nobody"; there is: a\.local/);
    const code = invite({ replaces: "a.local" });
    expect(pairing.invited(code)).toMatchObject({ replaces: { id, name: "a.local" } });
    const fresh = machine("b");
    expect(fresh.pair(code)).toEqual({ id, name: "a.local" });
    expect(state()).toMatchObject({ turn: LOST, rev: 0 });
    expect((await old.connect({ runner: id })).answer).toEqual(refusal("unknown"));
    expect((await fresh.connect({ runner: id })).answer).toMatchObject({ type: "welcome" });
  });

  it("cannot take the place of another as long as it is a runner itself", () => {
    const { machine, invite } = server();
    machine("a").pair();
    const other = machine("b");
    other.pair();
    expect(() => other.pair(invite({ replaces: "a.local" }))).toThrow(/this machine is the runner "b\.local" already/);
  });

  it("is refused as long as it is connected, for then there would be two", async () => {
    const { machine, invite, first } = server();
    const one = machine("a");
    one.pair();
    const line = await one.connect({ runner: first });
    const code = invite({ replaces: "a.local" });
    expect(() => machine("b").pair(code)).toThrow(/"a\.local" is connected; end it first/);
    line.cut();
    expect(machine("b").pair(code).id).toBe(first);
  });
});

describe("a runner that does not come back", () => {
  it("is declared lost by a person, who gets its tasks", async () => {
    const { machine, first, pairing, engine, create, claim } = server();
    const one = machine("a");
    one.pair();
    const line = await one.connect({ runner: first });
    const { id: task } = create();
    const { turn } = claim(task);
    expect(() => pairing.declareLost("b.local", kim)).toThrow(/runner/);
    expect(() => pairing.declareLost("a.local", kim)).toThrow("this runner is connected; stop its tasks instead");
    line.cut();
    expect(() => pairing.declareLost("a.local", ci)).toThrow(/person/);
    expect(pairing.declareLost("a.local", kim)).toMatchObject([{ id: task, state: "waiting" }]);
    expect(engine.getTurn(turn.id)).toMatchObject({ failure: { kind: "lost" }, diagnostic: "kim has declared the machine lost on which its agent ran" });
    expect(pairing.declareLost("a.local", kim)).toEqual([]);
    // It is still one of this server, and is let in when it does come back.
    expect((await one.connect({ runner: first })).answer).toMatchObject({ type: "welcome" });
  });

  it("may have had another time than the server, which is shown as long as it is connected", async () => {
    const { machine, first, pairing } = server();
    const one = machine("a");
    one.pair();
    const line = await one.connect({ runner: first, ahead: -5 * MINUTE });
    expect(Math.round(pairing.list()[0]!.clockMs! / MINUTE)).toBe(-5);
    line.cut();
    expect(pairing.list()).toMatchObject([{ connected: false, clockMs: null }]);
  });
});

describe("a runner that is revoked", () => {
  it("is told so at once, its open turns are given up, and it is refused from then on", async () => {
    const { machine, first, pairing, engine, create, claim, events } = server();
    const one = machine("a");
    one.pair();
    const line = await one.connect({ runner: first });
    const { id: task } = create();
    const { turn } = claim(task);
    expect(() => pairing.revoke("a.local", ci)).toThrow(/person/);
    pairing.revoke("a.local", kim);
    expect(engine.getTurn(turn.id)).toMatchObject({ failure: { kind: "lost" }, diagnostic: "kim has revoked the runner on which its agent ran" });
    expect(engine.getTask(task).state).toBe("waiting");
    expect(line.sent.at(-1)).toEqual(refusal("revoked"));
    expect((await one.connect({ runner: first })).answer).toEqual(refusal("revoked"));
    expect(pairing.list()).toMatchObject([{ connected: false, revokedAt: expect.any(String), refused: { why: "revoked", build: "1.2.3" } }]);
    pairing.revoke("a.local", kim);
    expect(events("runner.revoked")).toEqual([{ runner: first, name: "a.local" }]);
  });

  it("is not the one that new spaces begin on, and may be paired again", async () => {
    const { machine, first, pairing, engine } = server();
    const one = machine("a");
    one.pair();
    machine("b").pair();
    pairing.revoke(first, jo);
    expect(engine.firstRunner()).toBe("b");
    const again = machine("a");
    expect(again.pair(pairing.invite({ replaces: first }, jo).code).id).toBe(first);
    expect(pairing.list()).toMatchObject([{ id: first, revokedAt: null }, { id: "b" }]);
    expect((await one.connect({ runner: first })).answer).toEqual(refusal("unknown"));
  });
});

describe("the runner within a server", () => {
  it("is made where the server has none, and is the same one at every start", () => {
    const { pairing, engine, first } = server({ builtIn: true });
    expect(pairing.buildIn()).toBe(first);
    engine.run("delete from meta where key = 'runner'"); // the first machine that was paired has taken its place
    const id = pairing.buildIn();
    expect(id).not.toBe(first);
    expect(pairing.buildIn()).toBe(id);
    expect(engine.all("select id from runners order by rowid")).toEqual([{ id: first }, { id }]);
    expect(pairing.list()).toMatchObject([{ id, builtIn: true, name: "here" }]);
  });

  it("is let in again if it was revoked while it was one by itself", () => {
    const { pairing, engine, first } = server({ builtIn: true });
    engine.run("update runners set revoked_at = ? where id = ?", engine.stamp(), first);
    expect(pairing.buildIn()).toBe(first);
    expect(pairing.list()).toMatchObject([{ id: first, revokedAt: null }]);
  });
});
