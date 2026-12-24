import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_PREFIX, TjorchClient, type TaskEvent } from "@tjorch/client";
import { person, renderBrief, service } from "@tjorch/core";
import { directoryDocks, dockedAt } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";
import { endWith } from "../../core/test/helpers.js";
import { deskFor } from "../../runner/test/helpers.js";

let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** A server that starts no agents, unless told otherwise, and believes a header about who is asking. jo is the operator; jo and kim share the space "team". */
async function start(options: Partial<ServeOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-spaces-"));
  const [first, team, lab] = ["first", "team", "lab"].map((name) => mkdtempSync(join(tmpdir(), `tjorch-spaces-${name}-`))) as [string, string, string];
  writeFileSync(join(home, "login.mjs"), `export default { name: "login", apiVersion: 2, register(api) { api.identity.register(({ headers }) => (headers["x-login"] ? { kind: "person", id: String(headers["x-login"]) } : null)); } };`);
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, maxParallel: 0, login: "login", plugins: ["./login.mjs"], docks: directoryDocks({ first, list: () => [first, team, lab].map((id) => ({ id, title: id, directory: id, attachable: true })) }), agents: { a: { command: "true" }, b: { command: "true" } }, log: () => {}, ...options });
  const { url, engine } = server;
  const as = (who: string) => new TjorchClient({ url, fetch: (input, init) => fetch(input, { ...init, headers: { ...(init!.headers as Record<string, string>), "x-login": who } }) });
  await as("jo").createSpace({ id: "team", title: "Team", dock: team, docks: [{ id: lab, attach: "on_request" }], members: ["kim"] });
  return { url, engine, as, first, team, lab };
}

/** What kim gets from a stream, as it comes in. */
async function followed(address: string) {
  const heard = { text: "", ended: false };
  const res = await fetch(address, { headers: { "x-login": "kim", accept: "text/event-stream" } });
  const ended = () => (heard.ended = true); // the server may also cut the connection off
  void (async () => {
    for await (const chunk of res.body!) heard.text += Buffer.from(chunk).toString();
  })().then(ended, ended);
  return heard;
}

describe("spaces", () => {
  it("are there from the first login on, and list only what one is a member of", async () => {
    const { as, first, team, lab } = await start();
    expect((await as("kim").spaces()).spaces.map((s) => s.id)).toEqual(["kim", "team"]);
    expect((await as("lee").spaces()).spaces).toMatchObject([{ id: "lee", dock: first, members: ["lee"] }]);
    await expect(as("lee").space("team")).rejects.toMatchObject({ status: 404 });
    expect((await as("lee").docks()).docks.map((d) => d.id)).toEqual([first]);
    expect((await as("kim").docks()).docks.map((d) => d.id)).toEqual([first, team, lab]);
  });

  it("reach the docks and agents of the machine they are on, and no others", async () => {
    const { as, engine, first, team, lab } = await start();
    const near = engine.firstRunner();
    engine.run("insert into runners (id, name) values ('far', 'far')");
    dockedAt(engine, [], { runner: "far", docks: directoryDocks({ list: () => [team, lab].map((id) => ({ id, title: id, directory: id, attachable: true })) }) });
    engine.run("update spaces set runner_id = 'far' where id = 'team'");
    const places = async (who: string) => (await as(who).docks()).docks.map(({ runner, id }) => [runner, id]);
    expect(await places("kim")).toEqual([[near, first], ["far", team], ["far", lab]]);
    expect(await places("lee")).toEqual([[near, first]]);
    const { agents, accounts } = await as("jo").status();
    expect(agents.filter(({ runner }) => runner === near).map(({ name }) => name)).toEqual(["a", "b"]);
    expect(agents.find(({ runner, name }) => runner === "far" && name === "fake")).toBeDefined();
    expect(accounts.filter(({ name }) => name === "a").map(({ runner }) => runner)).toEqual([near, "far"]);
    const { space } = await as("jo").space("team");
    await expect(as("jo").updateSpace("team", { dock: first, revision: space.revision })).rejects.toMatchObject({ message: expect.stringContaining("there is no dock") });
    await expect(as("kim").createTask({ goal: "g", space: "team", agent: "nope", writes: [] })).rejects.toMatchObject({ message: expect.stringContaining('no agent named "nope"') });
    expect((await as("kim").createTask({ goal: "g", space: "team", agent: "fake", writes: [] })).task).toMatchObject({ dock: team, agent: "fake" });
  });

  it("know what is on the server's own machine as soon as it answers, also when that has changed while it was down", async () => {
    const [home, first] = ["home", "first"].map((name) => mkdtempSync(join(tmpdir(), `tjorch-spaces-${name}-`))) as [string, string];
    const run = async (agents: ServeOptions["agents"]) => {
      server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, maxParallel: 0, docks: directoryDocks({ first }), agents, log: () => {} });
      const status = await new TjorchClient({ url: server.url, token: server.operatorToken }).status();
      return [status.defaultAgent, ...status.agents.map(({ name }) => name)];
    };
    expect(await run({ a: { command: "true" } })).toEqual(["a", "a"]);
    expect(server!.engine.spaces.list(person("jo"))).toMatchObject([{ id: "jo", dock: first }]);
    await server!.close();
    expect(await run({ b: { command: "true" }, c: { command: "true" } })).toEqual(["b", "b", "c"]);
  });

  it("hide what is in them from everybody else, in every list and at every address", async () => {
    const { as, url, engine } = await start();
    const kim = as("kim");
    const { task } = await kim.createTask({ goal: "the secret plan", space: "team", writes: [] });
    const { attachment } = await kim.attach(task.id, { name: "a.txt", data: new Blob(["x"]) });
    const claim = engine.claim(task.id, { adapter: "generic", account: "a", cwd: "/" })!;
    engine.references.link(task.id, { kind: "pull_request", id: "acme/web#1", state: "open" }, person("kim"));
    endWith(engine, claim.turn.id, { kind: "ask", notes: "n", decision: { title: "Publish the secret plan?", background: "Why now." } });
    engine.endTurn(claim.turn.id, { exit: "ok" });
    const { automation } = await kim.createAutomation({ space: "team", goal: "secret", schedule: "0 0 1 1 *", writes: [] });

    const get = async (who: string, path: string) => (await fetch(`${url}${API_PREFIX}${path}`, { headers: { "x-login": who } })).status;
    const addresses = [`/tasks/${task.id}`, `/tasks/${task.id}/turns`, `/tasks/${task.id}/messages`, `/turns/${claim.turn.id}/output`, "/decisions/1", `/automations/${automation.id}`, `/attachments/${attachment.id}`, `/events?task=${task.id}`, "/tasks?space=team", "/usage?space=team", "/spaces/team", "/instructions?space=team", `/instructions?task=${task.id}`, "/instructions/space/versions?space=team"];
    for (const path of addresses) expect([path, await get("jo", path), await get("lee", path)]).toEqual([path, 200, 404]);

    const all = { person: "*" };
    const lists = (api: TjorchClient) => [api.tasks(all), api.decisions(all), api.automations(all), api.waits(all), api.search("secret", all), api.references()];
    for (const list of lists(as("jo"))) expect((await list).items.length).toBeGreaterThan(0);
    for (const list of lists(as("lee"))) expect((await list).items).toEqual([]);
    expect([(await as("jo").usage()).total.turns, (await as("lee").usage({ by: ["task"] })).total.turns]).toEqual([1, 0]);
    const post = (path: string, body: object) => fetch(`${url}${API_PREFIX}${path}`, { method: "POST", headers: { "x-login": "lee", "idempotency-key": path }, body: JSON.stringify(body) }).then((r) => r.status);
    expect(await post(`/tasks/${task.id}/close`, {})).toBe(404);
    expect(await post("/decisions/answer", { answers: [{ decision: 1, revision: 1, text: "yes" }] })).toBe(404);
    expect(await post("/decisions/snooze", { decisions: [1], until: "2099-01-01T00:00:00Z" })).toBe(404);
    expect(await post(`/automations/${automation.id}/run`, {})).toBe(404);
    expect(await post("/tasks", { goal: "g", space: "team" })).toBe(404);
    expect(await post("/instructions/space", { space: "team", text: "t", revision: 0 })).toBe(404);
    expect(engine.getTask(task.id).state).toBe("waiting");
  });

  it("have instructions that members write, beside those of the installation", async () => {
    const { as, engine } = await start();
    const kim = as("kim");
    expect(await kim.saveInstructions("space", { space: "team", text: "Use the staging server.", revision: 0 })).toMatchObject({ instructions: { revision: 1, by: { id: "kim" } } });
    await expect(kim.saveInstructions("installation", { text: "Be kind.", revision: 0 })).rejects.toMatchObject({ status: 403 });
    await as("jo").saveInstructions("installation", { text: "Tests first.", revision: 0 });
    const { parts, brief, space } = await kim.instructions({ space: "team" });
    expect(space).toBe("team");
    expect(parts).toMatchObject({ protocol: { bytes: Buffer.byteLength(parts.protocol.text) }, installation: { text: "Tests first.", bytes: 12, revision: 1 }, space: { text: "Use the staging server.", revision: 1 } });
    for (const part of Object.values(parts)) expect(brief.text).toContain(part.text);
    expect(brief.bytes).toBe(Buffer.byteLength(brief.text));
    // The brief of a task is the one its agent gets.
    const { task } = await kim.createTask({ goal: "Look at the login", space: "team", writes: [] });
    const { brief: shown } = await kim.instructions({ task: task.id });
    const claim = engine.claim(task.id, { adapter: "generic", account: "a", cwd: "/" })!;
    const time = /It is .*/;
    expect(renderBrief(engine.briefs.of(claim.turn.id), []).replace(time, "")).toBe(shown.text.replace(time, ""));

    await kim.saveInstructions("space", { space: "team", text: "Use nothing.", revision: 1 });
    expect((await kim.restoreInstructions("space", { space: "team", version: 1, revision: 2 })).instructions).toMatchObject({ text: "Use the staging server.", revision: 3 });
    expect((await kim.instructionsVersions("space", { space: "team" })).items.map((v) => v.revision)).toEqual([3, 2, 1]);
    expect((await as("lee").instructions()).parts).toMatchObject({ installation: { text: "Tests first." }, space: { text: "", revision: 0 } });
    await expect(kim.instructionsVersions("dock" as "space")).rejects.toMatchObject({ status: 404 });
  });

  it("keep their events to themselves, and those who may not read them still get the next one of theirs", async () => {
    const { as } = await start();
    const seen: TaskEvent[] = [];
    await as("lee").spaces();
    const stop = new AbortController();
    const reading = (async () => {
      for await (const e of as("lee").followEvents(0, stop.signal)) if (e.taskId !== null && seen.push(e)) return;
    })();
    for (let i = 0; i < 3; i++) await as("kim").createTask({ goal: "theirs", space: "team", writes: [] });
    const mine = await as("lee").createTask({ goal: "mine", writes: [] });
    await reading.finally(() => stop.abort());
    expect(seen).toMatchObject([{ kind: "task.created", taskId: mine.task.id }]);
    expect((await as("lee").events({ after: 0 })).events.filter((e) => e.taskId !== null).map((e) => e.taskId)).toEqual([mine.task.id]);
  });

  it("take a task in when a person moves it", async () => {
    const { as, team } = await start();
    const { task } = await as("kim").createTask({ goal: "g", writes: [] });
    await expect(as("jo").taskCommand(task.id, { command: "move", space: "team" })).rejects.toMatchObject({ status: 404 }); // not even the operator sees into the space of another
    expect((await as("kim").taskCommand(task.id, { command: "move", space: "team" })).task).toMatchObject({ space: "team", dock: team });
    expect((await as("jo").task(task.id)).task.space).toBe("team");
  });

  it("keep what their members know about a thing outside from those of another, who may work on it as well", async () => {
    const { as, engine } = await start();
    const pr = { kind: "pull_request", id: "acme/web#1" };
    const [kim, lee] = [as("kim"), as("lee")];
    const theirs = (await kim.createTask({ goal: "g", space: "team", writes: [] })).task.id;
    await kim.link(theirs, { ...pr, url: "https://git.example/1", title: "Our secret", state: "open" });
    for (const nothing of [pr, { ...pr, id: "acme/web#2" }]) await expect(lee.updateReference({ ...nothing, state: "merged" })).rejects.toMatchObject({ status: 404, message: `no task is about pull_request ${nothing.id}` });
    // With a task about the same thing one still learns nothing, and changes nothing there. That is true for agents, too.
    const mine = (await lee.createTask({ goal: "g", writes: [] })).task.id;
    const { turn } = engine.claim(mine, { adapter: "generic", account: "a", cwd: "/" })!;
    const { agent, close } = await deskFor(engine, turn.id);
    expect((await agent.link({ ...pr, title: "Look here" })).reference).toMatchObject({ url: null, title: "Look here", state: null });
    await close();
    await lee.updateReference({ ...pr, state: "merged", url: "https://elsewhere.example" });
    expect((await kim.task(theirs)).references).toMatchObject([{ title: "Our secret", state: "open", url: "https://git.example/1" }]);
    expect((await lee.references()).items).toMatchObject([{ reference: { title: "Look here", state: "merged" }, tasks: [{ id: mine }] }]);
    expect((await kim.events({ after: 0 })).events.filter((e) => e.kind === "reference.changed")).toHaveLength(1);
    // A program that looks after such things says so once, for everybody.
    engine.references.update({ ...pr, state: "closed" }, service("watcher"));
    expect([(await kim.task(theirs)).references, (await lee.task(mine)).references]).toMatchObject([[{ state: "closed" }], [{ state: "closed" }]]);
    // Unless it says who may know.
    engine.references.update({ ...pr, state: "merged", details: { checks: "ok" } }, service("watcher"), ["team"]);
    expect([(await kim.task(theirs)).references, (await lee.task(mine)).references]).toMatchObject([[{ state: "merged", details: { checks: "ok" } }], [{ state: "closed", details: null }]]);
    expect(() => engine.references.update({ ...pr, state: "open" }, service("watcher"), ["jo"])).toThrow(/no task is about/);
    // A task that moves takes along what is known about it.
    await kim.taskCommand(theirs, { command: "move", space: "kim" });
    expect((await kim.task(theirs)).references).toMatchObject([{ title: "Our secret", state: "merged", details: { checks: "ok" } }]);
    expect((await as("jo").references()).items).toEqual([]);
  });

  it("show nothing of tasks that were moved to another one, and nobody closes there what they do not see", async () => {
    const { as, engine } = await start();
    const [jo, kim] = [as("jo"), as("kim")];
    const { task: parent } = await kim.createTask({ goal: "parent", space: "team", writes: [] });
    const { task: child } = await kim.createTask({ goal: "secret child", parentId: parent.id, writes: [] });
    const { task: other } = await kim.createTask({ goal: "other child", parentId: parent.id, writes: [] });
    await kim.taskCommand(child.id, { command: "move", space: "kim" });
    expect((await jo.task(parent.id)).children.items.map((c) => c.id)).toEqual([other.id]);
    expect((await kim.task(parent.id)).children.items.map((c) => c.id)).toEqual([other.id, child.id]);
    const asked = await jo.taskCommand(parent.id, { command: "close" }).catch((err: Error) => err.message);
    expect(asked).toMatch(/other child.* one task created from task 1 is in a space you are not a member of and can only go on/);
    expect(asked).not.toContain("secret");
    await expect(jo.taskCommand(parent.id, { command: "close", children: "close" })).rejects.toMatchObject({ status: 403 });
    expect(engine.getTask(other.id).state).toBe("queued"); // all or nothing
    await jo.taskCommand(parent.id, { command: "close", children: "keep" });
    expect(engine.getTask(child.id).state).toBe("queued");

    const { automation } = await jo.createAutomation({ space: "team", goal: "secret look", writes: [] });
    const { run } = await jo.runAutomation(automation.id);
    await jo.taskCommand(run.tasks[0]!.id, { command: "move", space: "jo" });
    expect((await jo.automation(automation.id)).runs.items).toMatchObject([{ tasks: [{ title: "secret look" }] }]);
    expect([(await kim.automation(automation.id)).runs.items, (await kim.automationRuns(automation.id)).items, (await kim.automations({ person: "*" })).items.map((a) => a.lastRun)]).toMatchObject([[{ tasks: [] }], [{ tasks: [] }], [{ tasks: [] }]]);
  });

  it("let go of whoever leaves one, also in the middle of what they follow", async () => {
    const { as, engine, url } = await start();
    const { task } = await as("kim").createTask({ goal: "g", space: "team", person: "jo", writes: [] });
    const { turn } = engine.claim(task.id, { adapter: "generic", account: "a", cwd: "/" })!;
    const follow = (path: string) => followed(`${url}${API_PREFIX}${path}`);
    const [all, one] = [await follow("/events"), await follow(`/events?task=${task.id}`)];
    engine.checkpoint(turn.id, "for the team");
    await vi.waitUntil(() => all.text.includes("notes") && one.text.includes("notes"));
    const { space } = await as("jo").space("team");
    await as("jo").updateSpace("team", { members: ["jo"], revision: space.revision });
    [all, one].forEach((heard) => (heard.text = ""));
    engine.checkpoint(turn.id, "not for kim any more");
    engine.tx(() => engine.emit(null, null, person("jo"), "for.everybody", {}));
    await vi.waitUntil(() => one.ended && all.text.includes("for.everybody"));
    expect(one.text + all.text).not.toContain("notes");
  });

  it("let go of them as well while they follow the output of a turn", async () => {
    const { as, engine, url } = await start({ maxParallel: 1, run: { killGraceMs: 100 }, agents: { a: { command: "sh", args: ["-c", "while sleep 0.05; do date +tick-%N; done"] } } });
    const { task } = await as("jo").createTask({ goal: "g", space: "team", writes: [] });
    await vi.waitUntil(() => engine.activeTurn(task.id), { timeout: 5000 });
    const heard = await followed(`${url}${API_PREFIX}/turns/${engine.activeTurn(task.id)!.id}/output`);
    await vi.waitUntil(() => heard.text.includes("tick-"), { timeout: 5000 });
    const { space } = await as("jo").space("team");
    await as("jo").updateSpace("team", { members: ["jo"], revision: space.revision });
    await vi.waitUntil(() => heard.ended, { timeout: 5000 });
    expect(engine.activeTurn(task.id)).not.toBeNull();
  });
});

describe("a probe", () => {
  it("can run as the user tjorch itself runs as, so only operators say which, for which agent and where", async () => {
    const { as, url } = await start();
    const [jo, kim] = [new TjorchClient({ url, token: server!.operatorToken }), as("kim")];
    const refused = { status: 403, message: expect.stringContaining("only an operator can say which probe runs") };
    const read = { space: "team", goal: "g", writes: [], probe: ["cat", "operator-token"] };
    await expect(kim.createAutomation(read)).rejects.toMatchObject(refused);
    const { automation: plain } = await kim.createAutomation({ ...read, probe: null });
    await expect(kim.updateAutomation(plain.id, { probe: read.probe, revision: plain.revision })).rejects.toMatchObject(refused);
    expect((await kim.automations({ person: "*" })).items).toMatchObject([{ id: plain.id, probe: null, revision: plain.revision }]); // nothing of it stayed

    const { automation } = await jo.createAutomation({ ...read, probe: ["true"], person: "kim" });
    await expect(kim.duplicateAutomation(automation.id)).rejects.toMatchObject(refused);
    await expect(kim.updateAutomation(automation.id, { probe: ["false"], revision: automation.revision })).rejects.toMatchObject(refused);
    await expect(kim.updateAutomation(automation.id, { space: "kim", person: "kim", revision: automation.revision })).rejects.toMatchObject(refused); // there `./check.sh` is another file
    await expect(kim.updateAutomation(automation.id, { agent: "b", revision: automation.revision })).rejects.toMatchObject(refused); // which may run as another user, who may do more
    const { automation: own } = await jo.createAutomation({ ...read, probe: null });
    // The rest is the members' as before, and so is taking the probe away.
    const { automation: changed } = await kim.updateAutomation(automation.id, { goal: "h", probe: ["true"], revision: automation.revision });
    expect(changed).toMatchObject({ goal: "h", probe: ["true"] });
    expect((await kim.updateAutomation(automation.id, { probe: null, revision: changed.revision })).automation.probe).toBeNull();
    expect((await jo.updateAutomation(own.id, { probe: ["true"], revision: own.revision })).automation.probe).toEqual(["true"]);
  });
});
