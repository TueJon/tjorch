// The built-in web UI in a real browser. Without one these tests are left out, except where a CI has to have it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, describe, it, vi } from "vitest";
import { TjorchClient } from "@tjorch/client";
import { person } from "@tjorch/core";
import { openRunnerHome, runAlone } from "@tjorch/runner";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";
import { browse, chromium, type Browser } from "./browser.js";
import { endWith } from "../../core/test/helpers.js";

const jo = person("jo");
let server: Running;
let page: Browser;
let home: string;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "tjorch-ui-"));
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, maxParallel: 0, docks: directoryDocks({ first: home }), agents: { a: { command: "true" } }, log: () => {} });
  page = await browse();
  await page.open(`${server.url}/#token=${server.operatorToken}`);
  await vi.waitUntil(() => page.run("location.hash === '#/' && document.querySelector('#app > *') !== null").catch(() => false), { timeout: 10_000 });
}, 30_000);
afterEach(async () => {
  await page.close();
  await server.close();
});

/** Goes to a page of the UI and waits for what is to be there. */
async function go(route: string, selector: string) {
  await page.run(`void (location.hash = ${JSON.stringify(route)})`);
  await there(selector);
}
const there = (selector: string) => vi.waitUntil(() => page.run(`document.querySelector(${JSON.stringify(selector)}) !== null`), { timeout: 10_000 });
const sees = (text: string) => vi.waitUntil(() => page.run(`document.body?.textContent.includes(${JSON.stringify(text)})`), { timeout: 10_000 });
/** Waits until the page has been drawn anew by itself, which it does every three seconds. */
async function refreshed() {
  await page.run("void (window.old = document.querySelector('#app > *'))");
  await vi.waitUntil(() => page.run("!window.old.isConnected"), { timeout: 10_000 });
}
const field = (key: string) => `document.querySelector('[data-key="${key}"]')`;

function ask(title: string) {
  const task = server.engine.createTask({ goal: "Look after it", title: "A task", writes: [] }, jo);
  const { turn } = server.engine.claim(task.id, { adapter: "generic", account: "a", cwd: "/" })!;
  endWith(server.engine, turn.id, { kind: "ask", notes: "n", decision: { title, background: "Why now.", details: "All about it", options: [{ label: "Yes", effect: "It goes", recommended: true }, { label: "No", effect: "It stays" }], evidence: { reasoning: "because", files: [{ path: "a.ts", added: 1, removed: 0, diff: "+x" }] } } });
  server.engine.endTurn(turn.id, { exit: "ok" });
  return task;
}

async function answer(title: string, given: { option?: string; text?: string; reject?: boolean }) {
  const task = ask(title);
  const api = new TjorchClient({ url: server.url, token: server.operatorToken });
  const [open] = (await api.decisions({ task: task.id })).items;
  await api.answer([{ decision: open!.id, revision: open!.revision, ...given }]);
  return task;
}

describe.skipIf(!chromium && !process.env.CI)("the web UI", () => {
  it("draws a page anew without taking away what somebody has typed, opened or chosen", async () => {
    const task = ask("Shall it go?");
    await go(`#/task/${task.id}`, ".needs-box");
    await page.run(`${field("answer")}.focus()`);
    await page.type("a long and careful answer");
    await page.run(`${field("message")}.focus()`);
    await page.type("and a message");
    await page.run("document.querySelectorAll('details').forEach((d) => (d.open = true)); [...document.querySelectorAll('button')].find((b) => b.textContent.startsWith('Yes')).focus()");
    const state = () => page.run(`[${field("answer")}.value, ${field("message")}.value, document.activeElement.textContent, [...document.querySelectorAll('details')].map((d) => d.open)]`);
    const before = await state();
    expect(before).toEqual(["a long and careful answer", "and a message", "Yes (recommended)", [true, true, true, true]]);
    await refreshed();
    expect(await state()).toEqual(before);
    // Neither does something else that is done on the page, and a form that was sent is empty.
    await page.run(`${field("message")}.focus()`);
    await page.key("Enter");
    await sees("Messages not yet delivered");
    expect(await state()).toEqual(["a long and careful answer", "", "", [true, true, true, true]]);
    // What was typed for one task is not in the next one.
    const other = ask("Another?");
    await page.run(`void (location.hash = '#/task/${other.id}')`);
    await sees("Another?");
    expect(await state()).toEqual(["", "", expect.any(String), [false, false, false, false]]);
  }, 60_000);

  it("shows why something was refused, and keeps what was typed", async () => {
    const task = ask("Shall it go?");
    await go(`#/task/${task.id}`, ".needs-box");
    await page.run(`${field("message")}.focus()`);
    await page.type("x".repeat(1_100_000));
    await page.key("Enter");
    const said = () => page.run<string>("document.getElementById('said').textContent");
    await vi.waitUntil(async () => (await said()) !== "");
    expect(await said()).toBe("the request body is larger than 1000 kB");
    expect(await page.run(`${field("message")}.value.length`)).toBe(1_100_000);
    // A button of a page that is out of date as well.
    server.engine.close(task.id, "not needed", jo);
    await page.run("[...document.querySelectorAll('button')].find((b) => b.textContent.startsWith('Restart')).click()");
    await vi.waitFor(async () => expect(await said()).toMatch(/closed/), { timeout: 5000 });
  }, 60_000);

  it("tells an operator what about the server gets tight, and what takes the room", async () => {
    server.engine.createTask({ goal: "A large task", writes: [] }, jo);
    await server.close();
    server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, maxParallel: 0, docks: directoryDocks({ first: home }), agents: { a: { command: "true" } }, maxStorageGb: 0.0001, log: () => {} });
    await page.open(`${server.url}/#token=${server.operatorToken}`);
    await sees("so it takes no new files");
    await page.run("[...document.querySelectorAll('.needs-box a')].find((a) => a.textContent === 'What takes the room').click()");
    await there(".stored");
    const text = await page.run<string>("document.getElementById('app').innerText");
    expect(text).toMatch(/Attachments\s+0 kB/);
    expect(text).toMatch(/#1 A large task\s+database \d+ kB\s+\d+ kB/);
  }, 60_000);

  it("names the machines as soon as there are two, and says what waits for one that is away", async () => {
    const { engine } = server;
    const text = () => page.run<string>("document.getElementById('app').innerText");
    engine.createTask({ goal: "Stays here", writes: [] }, jo);
    await refreshed();
    expect(await text()).not.toContain("on here");
    const seen = new Date(Date.now() - 2 * 3600_000).toISOString();
    engine.run("insert into runners (id, name, key, seen_at) values ('far', 'workshop', 'k', ?)", seen);
    engine.machines.says("far", engine.machines.known(engine.firstRunner()));
    // It was missed before this server was started, so nobody has to wait ten minutes for it now.
    engine.run("insert into meta (key, value) values ('warning:runner:far', ?)", JSON.stringify({ event: 0, since: seen, text: "" }));
    engine.spaces.create({ id: "field", title: "Field", dock: home, members: ["jo"], runner: "far" }, jo);
    const task = engine.createTask({ goal: "Goes over there", space: "field", writes: [] }, jo);
    await sees('The machine "workshop" is not connected. 1 task waits for it.');
    expect(await text()).toMatch(/A machine is missing[^]*last heard of 2 h ago/);
    await sees("on workshop");
    expect(await text()).toContain("on here");
    await go(`#/task/${task.id}`, ".panel.box");
    expect(await text()).toContain("space field on workshop");
    expect(await text()).toContain("The machine workshop is not connected\nLast heard of 2 h ago. What you do here counts at once; the task goes on when the machine is back.");
    await go("#/new", "select");
    expect(await text()).toContain("Field on workshop");
  }, 60_000);

  it("shows the command that lets the first machine in, as long as there is none, and goes on by itself then", async () => {
    await server.close();
    server = await serve({ dataDir: mkdtempSync(join(tmpdir(), "tjorch-ui-alone-")), port: 0, person: "jo", login: "password", runner: false, agents: {}, log: () => {} });
    const api = new TjorchClient({ url: server.url, token: server.operatorToken });
    // Whoever cannot invite a machine reads who can.
    await page.open((await api.invite("kim")).link);
    await there("form input[type=password]");
    for (const nth of [0, 1]) {
      await page.run(`document.querySelectorAll('input[type=password]')[${nth}].focus()`);
      await page.type("a long password of kim");
    }
    await page.key("Enter");
    await sees("An operator of this server lets a machine with agents in");
    expect(server.engine.all("select 1 from runner_invites")).toEqual([]);

    await page.open("about:blank"); // or the browser would only follow the link within the page
    await page.open(`${server.url}/#token=${server.operatorToken}`);
    await sees("Let the first machine in");
    const command = () => page.run<string>("document.querySelector('.box code').textContent");
    const first = await command();
    expect(first).toMatch(new RegExp(`^tjorch runner pair ${server.url} [\\w-]{20,}$`));
    await refreshed();
    expect(await command()).toBe(first);
    await page.run("[...document.querySelectorAll('button')].find((b) => b.textContent === 'New code').click()");
    await vi.waitFor(async () => expect(await command()).not.toBe(first), { timeout: 5000 });

    // Typed at the machine it is for, that has this server go on.
    const [address, code] = (await command()).split(" ").slice(3) as [string, string];
    const dataDir = mkdtempSync(join(tmpdir(), "tjorch-ui-machine-"));
    const { identity, close } = openRunnerHome(dataDir, { agents: {} });
    const { runner } = await api.pairRunner(code, { id: identity.id, key: identity.ask().public, name: null, host: "far.local", rev: 0, boots: [] });
    identity.letIn({ server: address, id: runner!.id, code });
    close();
    const machine = await runAlone({ dataDir, docks: directoryDocks({ first: home }), agents: { a: { command: "true" } }, log: () => {} });
    try {
      await sees("No tasks yet.");
      expect(await page.run<string>("document.getElementById('app').innerText")).not.toContain("machine");
    } finally {
      await machine.close();
    }
  }, 60_000);

  it("lets a command line in by the code it shows, and ends it", async () => {
    const api = new TjorchClient({ url: server.url });
    const { code, page: address } = await api.askForLogin("laptop", "0".repeat(64));
    expect(address).toBe(`${server.url}/#/logins`);
    await go("#/logins", "form");
    await sees("Nowhere. You are here with the operator token.");
    const click = (text: string) => page.run(`[...document.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(text)}).click()`);
    await page.run("document.querySelector('[aria-label=Code]').focus()");
    await page.type("AAAA-BBBB");
    await click("Let it in");
    await sees("no command line has this code");
    expect(await page.run("document.querySelector('[aria-label=Code]').value")).toBe("AAAA-BBBB");
    await page.run("document.querySelector('[aria-label=Code]').select()");
    await page.type(code);
    await click("Let it in");
    await sees("The command line on laptop is logged in as you.");
    await there("[aria-label='End laptop']");
    await click("End");
    await sees("Nowhere. You are here with the operator token.");
    expect(server.engine.all("select 1 from logins")).toEqual([]);
  }, 60_000);

  it("lists every answer that was given beside the tasks, finds one by its words, and leads to its task", async () => {
    const text = () => page.run<string>("document.getElementById('app').innerText");
    await page.run("[...document.querySelectorAll('nav a')].find((a) => a.textContent === 'Answers').click()");
    await sees("No answers yet.");
    const first = await answer("Shall the harbour open?", { option: "1" });
    await answer("Which colour?", { text: "Green, like the door" });
    await answer("Drop the archive?", { reject: true });
    await sees("Drop the archive?");
    expect(await text()).toMatch(/Drop the archive\?\s+Rejected[^]*Which colour\?\s+Green, like the door[^]*Shall the harbour open\?\s+Yes/);
    expect(await page.run("document.querySelector('nav a.active').textContent")).toBe("Answers");
    await page.run("document.querySelector('[aria-label=\"Search the answers\"]').focus()");
    await page.type("harbour");
    await page.key("Enter");
    await vi.waitUntil(async () => !(await text()).includes("Which colour?"), { timeout: 5000 });
    expect(await text()).toContain("Shall the harbour open?");
    await page.run("document.querySelector('.row').click()");
    await vi.waitUntil(() => page.run(`location.hash === '#/task/${first.id}'`), { timeout: 5000 });
  }, 60_000);

  it("shows all automations and names every field, and fits on a small telephone", async () => {
    ask(`${"x".repeat(80)}?`);
    for (let i = 1; i <= 120; i++) server.automations.create({ goal: `automation ${i} that looks after something`, writes: [] }, jo);
    await answer(`${"y".repeat(80)}?`, { text: "z".repeat(80) });
    await page.size(360, 740);
    const width = () => page.run("document.documentElement.scrollWidth");
    for (const [route, selector] of [["#/", ".row"], ["#/task/1", ".needs-box"], ["#/new", "textarea"], ["#/instructions", "textarea"], ["#/password", "form"], ["#/logins", "form"], ["#/storage", ".stored"], ["#/answers", ".row"], ["#/automations", ".row"]] as const) {
      await go(route, selector);
      await page.run("document.querySelectorAll('details').forEach((d) => (d.open = true))");
      expect([route, await width()]).toEqual([route, 360]);
      expect([route, await page.run("[...document.querySelectorAll('input:not([type=hidden]), textarea, select')].filter((e) => !e.labels.length && !e.ariaLabel).map((e) => e.outerHTML)")]).toEqual([route, []]);
    }
    const rows = () => page.run("document.querySelectorAll('.row').length");
    expect(await rows()).toBe(100);
    await page.run("[...document.querySelectorAll('button')].find((b) => b.textContent === 'Show more').click()");
    await vi.waitUntil(async () => (await rows()) === 120, { timeout: 5000 });
    // The focus stays on the button of the same automation when there is a new one before it.
    await page.run("document.querySelectorAll('.row')[2].querySelector('button').focus()");
    server.automations.create({ goal: "one more", writes: [] }, jo);
    await refreshed();
    expect(await page.run("document.activeElement.closest('.row').querySelector('.title').textContent")).toBe("automation 118 that looks after something");
  }, 60_000);
});
