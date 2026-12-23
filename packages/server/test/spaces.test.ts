import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { API_PREFIX, TjorchClient, type TaskEvent } from "@tjorch/client";
import { person, renderBrief } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";

let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** A server that starts no agents and believes a header about who is asking. jo is the operator; jo and kim share the space "team". */
async function start() {
  const home = mkdtempSync(join(tmpdir(), "tjorch-spaces-"));
  const [first, team, lab] = ["first", "team", "lab"].map((name) => mkdtempSync(join(tmpdir(), `tjorch-spaces-${name}-`))) as [string, string, string];
  writeFileSync(join(home, "login.mjs"), `export default { name: "login", apiVersion: 2, register(api) { api.identity.register(({ headers }) => (headers["x-login"] ? { kind: "person", id: String(headers["x-login"]) } : null)); } };`);
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, maxParallel: 0, login: "login", plugins: ["./login.mjs"], docks: directoryDocks({ first, list: () => [first, team, lab].map((id) => ({ id, title: id, directory: id, attachable: true })) }), agents: { a: { command: "true" } }, log: () => {} });
  const { url, engine } = server;
  const as = (who: string) => new TjorchClient({ url, fetch: (input, init) => fetch(input, { ...init, headers: { ...(init!.headers as Record<string, string>), "x-login": who } }) });
  await as("jo").createSpace({ id: "team", title: "Team", dock: team, docks: [{ id: lab, attach: "on_request" }], members: ["kim"] });
  return { url, engine, as, first, team, lab };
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

  it("hide what is in them from everybody else, in every list and at every address", async () => {
    const { as, url, engine } = await start();
    const kim = as("kim");
    const { task } = await kim.createTask({ goal: "the secret plan", space: "team", writes: [] });
    const { attachment } = await kim.attach(task.id, { name: "a.txt", data: Buffer.from("x").toString("base64") });
    const claim = engine.claim(task.id, { adapter: "generic", account: "a", cwd: "/" })!;
    engine.references.link(task.id, { kind: "pull_request", id: "acme/web#1", state: "open" }, person("kim"));
    engine.endWith(claim.turn.id, claim.token, { kind: "ask", notes: "n", decision: { title: "Publish the secret plan?", background: "Why now." } });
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
    expect(await post("/decisions/snooze", { decisions: [1], minutes: 5 })).toBe(404);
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
});
