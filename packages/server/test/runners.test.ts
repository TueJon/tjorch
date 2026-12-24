// The door for runners on other machines: how one is paired over HTTP and let in over a real socket.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TjorchClient } from "@tjorch/client";
import { newKey, person, PROTOCOL, signed, type End, type FromRunner, type ToRunner } from "@tjorch/core";
import { connectTo, doorOf, openRunnerHome } from "@tjorch/runner";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";

let server: Running | undefined;
const open: Array<End<FromRunner>> = [];
afterEach(async () => {
  for (const end of open.splice(0)) end.close("the test is over");
  await server?.close();
  server = undefined;
});

async function start(more: Partial<ServeOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "tjorch-runners-ws-"));
  const dataDir = mkdtempSync(join(tmpdir(), "tjorch-runners-"));
  server = await serve({ dataDir, port: 0, person: "jo", login: "password", docks: directoryDocks({ first: directory }), agents: {}, log: () => {}, ...more });
  const { url } = server;
  return { url, dataDir, operator: new TjorchClient({ url, token: server.operatorToken }), nobody: new TjorchClient({ url }) };
}

const key = newKey();
const machine = { id: "far", key: key.public, name: null, host: "far.local", rev: 0, boots: [] };

/** Connects to the door and says who it is, signing for `host`; gives what the server says to that. */
async function connect(url: string, host = doorOf(url).host) {
  const end = await connectTo(doorOf(url).address);
  open.push(end);
  const heard: ToRunner[] = [];
  let closed: string | null = null;
  let next = () => {};
  end.open({ message: (text) => (heard.push(JSON.parse(text) as ToRunner), next()), closed: (why) => ((closed = why), next()) });
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise<void>((resolve) => (next = resolve));
  };
  await until(() => heard.length === 1);
  const { nonce } = heard[0] as { nonce: string };
  end.send({ type: "hello", protocol: PROTOCOL, build: "1.2.3", runner: "far", signature: signed(key, { host, nonce, runner: "far" }), boot: "boot", now: Date.now(), rev: 0, boots: [], tasks: [] });
  await until(() => heard.length === 2);
  return {
    answer: heard[1]!,
    gone: () => until(() => closed !== null).then(() => closed),
    last: () => heard.at(-1),
    /** Waits for the question with this name and answers it. */
    answers: async (name: string, ok: unknown) => {
      const asked = () => heard.find((frame) => frame.type === "ask" && frame.name === name) as { id: number } | undefined;
      await until(() => asked() !== undefined);
      end.send({ type: "answer", id: asked()!.id, ok } as FromRunner);
    },
  };
}

describe("a runner on another machine", () => {
  it("is invited by an operator, paired by whoever has the code, and let in with its key", async () => {
    const { url, operator, nobody } = await start();
    const { code, until, address } = await operator.inviteRunner({ name: "laptop" });
    expect(address).toBe(url);
    expect(await nobody.pairRunner(code)).toEqual({ operator: "jo", build: expect.any(String), protocol: PROTOCOL, invitation: { name: "laptop", replaces: null, until }, runner: null });
    expect((await connect(url)).answer).toMatchObject({ type: "refused", why: "unknown" });
    expect(await nobody.pairRunner(code, machine)).toMatchObject({ invitation: null, runner: { id: "far", name: "laptop" } });
    expect((await connect(url, "other.example.com")).answer).toMatchObject({ type: "refused", why: "unknown" });
    const line = await connect(url);
    expect(line.answer).toMatchObject({ type: "welcome", have: 0, open: [] });
    expect((await operator.runners()).runners).toMatchObject([{ name: "here", builtIn: true, connected: true }, { id: "far", name: "laptop", builtIn: false, connected: true }]);
    await expect(operator.declareRunnerLost("laptop")).rejects.toMatchObject({ code: "invalid_state" });
    expect((await operator.revokeRunner("laptop")).runners).toMatchObject([{ name: "here" }, { id: "far", connected: false, revokedAt: expect.any(String) }]);
    expect(await line.gone()).toBe("this runner was revoked at the server");
    expect(line.last()).toMatchObject({ type: "refused", why: "revoked" });
    expect(await operator.declareRunnerLost("laptop")).toEqual({ tasks: [] });
  });

  it("does not keep the server from ending, whether it has said who it is or not", async () => {
    const { url, dataDir, operator, nobody } = await start();
    await nobody.pairRunner((await operator.inviteRunner({})).code, machine);
    const line = await connect(url);
    const silent = await connectTo(doorOf(url).address);
    const cut = new Promise((closed) => silent.open({ message: () => {}, closed }));
    const begun = Date.now();
    await server!.close();
    server = undefined;
    expect(Date.now() - begun).toBeLessThan(5000);
    expect([await line.gone(), await cut]).toEqual(Array(2).fill("the server is being stopped"));
    const db = new DatabaseSync(join(dataDir, "tjorch.db"));
    expect(Date.parse(db.prepare("select seen_at from runners where id = 'far'").get()!.seen_at as string)).toBeGreaterThanOrEqual(begun);
    db.close();
  });

  it("is a matter of operators, and of nobody without a code", async () => {
    const { operator, nobody } = await start();
    for (const refused of [nobody.runners(), nobody.inviteRunner({}), nobody.revokeRunner("here"), nobody.declareRunnerLost("here")]) await expect(refused).rejects.toMatchObject({ status: 401 });
    await expect(nobody.pairRunner("AAAA-BBBB")).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/this code is wrong/) });
    await expect(operator.revokeRunner("here")).rejects.toMatchObject({ message: expect.stringMatching(/part of this server/) });
  });

  it("is named to everybody whose spaces are on it, and can be the one that new spaces begin on", async () => {
    const { url, operator, nobody } = await start();
    const { code } = await operator.inviteRunner({ name: "laptop" });
    await nobody.pairRunner(code, machine);
    await connect(url);
    const own = { id: server!.engine.firstRunner(), name: "here", connected: true, seenAt: expect.any(String), revokedAt: null, spaces: ["jo"] };
    expect((await operator.status()).runners).toEqual([own]);
    await expect(operator.makeRunnerDefault("laptop")).rejects.toMatchObject({ code: "invalid_state", message: expect.stringMatching(/^nothing is known of the machine/) });
    server!.engine.machines.says("far", server!.engine.machines.known(own.id));
    await expect(nobody.makeRunnerDefault("laptop")).rejects.toMatchObject({ status: 401 });
    expect((await operator.makeRunnerDefault("laptop")).runners).toMatchObject([{ name: "here", default: false }, { name: "laptop", default: true }]);
    open.pop()!.close("the lid is shut");
    await vi.waitFor(async () => expect((await operator.runners()).runners).toMatchObject([{ connected: true }, { connected: false }]));
    const dock = (await operator.docks()).docks[0]!.id;
    expect((await operator.createSpace({ id: "field", title: "Field", dock })).space.runner).toBe("far");
    expect((await operator.createSpace({ id: "yard", title: "Yard", dock, runner: "here" })).space.runner).toBe(own.id);
    expect((await operator.status()).runners).toEqual([{ ...own, spaces: ["jo", "yard"] }, { id: "far", name: "laptop", connected: false, seenAt: expect.any(String), revokedAt: null, spaces: ["field"] }]);
    await expect(operator.agents(false, "laptop")).rejects.toMatchObject({ code: "away", status: 409, message: expect.stringMatching(/^the machine "laptop" has not been connected since /) });
  });

  it("takes over a space whose machine is away, once a person has heard what that means; one that is away itself gets none", async () => {
    const { url, operator, nobody } = await start();
    await nobody.pairRunner((await operator.inviteRunner({ name: "laptop" })).code, machine);
    await connect(url);
    const own = server!.engine.firstRunner();
    server!.engine.machines.says("far", server!.engine.machines.known(own));
    open.pop()!.close("the lid is shut");
    await vi.waitFor(async () => expect((await operator.runners()).runners).toMatchObject([{ connected: true }, { connected: false }]));
    const dock = (await operator.docks()).docks[0]!.id;
    await operator.createSpace({ id: "field", title: "Field", dock, runner: "laptop" });
    const away = { code: "away", status: 409, message: expect.stringMatching(/^the machine "laptop" has not been connected since /) };

    await expect(operator.updateSpace("jo", { runner: "laptop", revision: (await operator.space("jo")).space.revision })).rejects.toMatchObject(away);
    expect((await operator.space("jo")).space.runner).toBe(own);

    await expect(nobody.spaceMove("field", { runner: "here" })).rejects.toMatchObject({ status: 401 });
    await expect(operator.spaceMove("field", { runner: "laptop" })).rejects.toMatchObject({ code: "invalid_input", message: expect.stringMatching(/is on the machine "laptop" already/) });
    await expect(operator.spaceMove("field", { runner: "attic" })).rejects.toMatchObject({ status: 404 });
    expect(await operator.spaceMove("field", { runner: "here", docks: ["cellar"] })).toMatchObject({ refused: [expect.stringMatching(/cellar/)] });
    expect(await operator.spaceMove("field", { runner: "here" })).toEqual({ runner: own, name: "here", refused: [], away: null, places: [], left: [], missing: [] });
    const { revision } = (await operator.space("field")).space;
    expect((await operator.updateSpace("field", { runner: "here", revision })).space).toMatchObject({ runner: own, dock, revision: revision + 1 });
  });

  it("says what it stores for each task, which is missing as long as it is away", async () => {
    const { url, operator, nobody } = await start();
    const { engine } = server!;
    const jo = person("jo");
    await nobody.pairRunner((await operator.inviteRunner({ name: "laptop" })).code, machine);
    await nobody.pairRunner((await operator.inviteRunner({ name: "attic" })).code, { ...machine, id: "attic", key: newKey().public });
    const task = engine.createTask({ goal: "Over there", agent: "a", writes: [] }, jo);
    const { turn } = engine.claim(task.id, { adapter: "generic", account: "a", cwd: "/" })!;
    engine.endTurn(turn.id, { exit: "ok" });
    engine.close(task.id, null, jo);
    engine.run("update tasks set finished_at = '2020-01-01T00:00:00.000Z' where id = ?", task.id);
    const line = await connect(url);

    const asked = operator.storage();
    // A turn and a directory that the server does not know count for the machine, and for no task.
    await line.answers("storage", { output: { bytes: 7000, largest: [[turn.id, 5000], [999, 1000]] }, worktrees: { bytes: 90_000, largest: [[`task-${task.id}`, 60_000], ["else", 30_000]] } });
    const { runners, tasks, spaces, room } = await asked;
    expect(runners).toEqual([
      { name: "here", output: 0, worktrees: 0 },
      { name: "laptop", output: 7000, worktrees: 90_000 },
      { name: "attic", output: null, worktrees: null },
    ]);
    expect(tasks).toMatchObject([{ id: task.id, output: 5000, worktrees: 60_000 }]);
    expect(spaces).toMatchObject([{ space: "jo", output: 5000, worktrees: 60_000 }]);
    // `keepFilesDays` of the server makes no room on another machine.
    expect(room.filter(({ output }) => output > 0)).toEqual([]);
  });

  it("gets no connection through a page of somebody else", async () => {
    const { url } = await start();
    const answer = await new Promise<string>((resolve) => {
      const socket = new WebSocket(doorOf(url).address, { headers: { origin: "https://evil.example.com" } } as unknown as string[]);
      socket.addEventListener("error", () => resolve("refused"));
      socket.addEventListener("open", () => resolve("open"));
    });
    expect(answer).toBe("refused");
  });
});

describe("a server without a runner of its own", () => {
  it("starts nothing, and has no space before a machine has been let in", async () => {
    const { dataDir, operator } = await start({ runner: false, docks: undefined });
    expect((await operator.runners()).runners).toEqual([]);
    expect(await operator.status()).toMatchObject({ agents: [], defaultAgent: null });
    expect((await operator.spaces()).spaces).toEqual([]);
    await expect(operator.createTask({ goal: "x" })).rejects.toMatchObject({ code: "invalid_state", message: "there is no machine with agents yet; `tjorch runner invite` at the server lets one in" });
    expect(existsSync(join(dataDir, "dock"))).toBe(false);
  });

  it("does not run in the directory of a runner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tjorch-runners-"));
    const { identity, close } = openRunnerHome(dataDir, { agents: {} });
    identity.ask();
    identity.letIn({ server: "https://tjorch.example.com", id: "one", code: "AAAA" });
    close();
    await expect(start({ dataDir })).rejects.toThrow(`the agents of this machine work for https://tjorch.example.com, and ${dataDir} belongs to that`);
    expect(existsSync(join(dataDir, "tjorch.db"))).toBe(false);
  });
});
