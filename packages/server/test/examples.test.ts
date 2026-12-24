// The example plugins work as docs/plugins.md says, and its code is theirs, so neither can go stale.
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { TjorchClient, type EndTurn } from "@tjorch/client";
import { person } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";
import { endWith } from "../../core/test/helpers.js";

const root = join(import.meta.dirname, "../../..");
const first = join(root, "examples/first-plugin");
const company = join(root, "examples/company-plugin");
const jo = person("jo");

let server: Running | undefined;
let site: Server | undefined;
afterEach(async () => {
  await server?.close();
  site?.close();
  server = undefined;
});

async function until(check: () => unknown, what: string) {
  for (const end = Date.now() + 8000; !(await check()); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** Answers every path with what `pages` says, and keeps what is posted. */
async function web(pages: Record<string, unknown>) {
  const posted: Array<Record<string, unknown>> = [];
  site = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "POST") posted.push(JSON.parse(body));
      else if (!req.headers.authorization?.endsWith("s3cret") && req.url !== "/") res.statusCode = 401;
      res.end(typeof pages[req.url!] === "string" ? pages[req.url!] : JSON.stringify(pages[req.url!] ?? {}));
    });
  });
  await new Promise<void>((resolve) => site!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(site.address() as AddressInfo).port}`, posted };
}
async function start(options: Partial<ServeOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-examples-"));
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: home }), agents: { a: { command: "true" } }, maxParallel: 0, tickMs: 20, log: () => {}, pluginRetryMs: 20, ...options });
  const { engine, url } = server;
  /** A task whose turn has ended in this way. */
  const task = (ending: EndTurn, more: object = {}) => {
    const { id } = engine.createTask({ goal: "g", agent: "a", writes: [], ...more }, jo);
    const claim = engine.claim(id, { adapter: "generic", account: "a", cwd: home })!;
    endWith(engine, claim.turn.id, ending);
    engine.endTurn(claim.turn.id, { exit: "ok" });
    return id;
  };
  return { engine, url, task, api: new TjorchClient({ url, token: server.operatorToken }) };
}

describe("the first plugin", () => {
  it("passes its own test", async () => {
    await promisify(execFile)(process.execPath, ["--test", join(first, "index.test.ts")]);
  });

  it("wakes a task when the page shows the text", async () => {
    const pages = { "/": "Version 1" };
    const { url } = await web(pages);
    const { api, engine, task } = await start({ checkIntervalSeconds: 0.05 });
    expect((await api.addPlugin(first)).plugins).toMatchObject([{ id: "website", running: true, problem: null }]);
    const id = task({ kind: "wait", notes: "n", reason: "the release", check: { name: "website:shows", args: { url, text: "Version 2" } } });
    await until(() => engine.activeWait(id)?.evidence, "a first look");
    pages["/"] = "Version 2";
    await until(() => engine.getTask(id).state === "queued", "the task to be woken");
  });
});

describe("the plugin of a company", () => {
  const settings = (url: string) => ({ larkfield: { url, token: "s3cret", chat: `${url}/chat`, proxySecret: "p", spaces: ["jo", "workshop"] } });

  it("provides a check, passes questions and answers on, follows tasks up and starts automations", async () => {
    const news = { released: [], replies: [] as unknown[], messages: [] as unknown[], regretted: [] as unknown[], cancelled: [] as unknown[] };
    const { url, posted } = await web({ "/releases/2.4": { live: true, error: null }, "/news": news, "/alerts": [{ id: "a1", site: "shop", text: "slow" }] });
    const { api, engine, task } = await start({ plugin: settings(url), publicUrls: ["https://tjorch.larkfield.example"] });
    // What the news say is about something that is there before the plugin starts.
    const automation = await api.createAutomation({ goal: "look at the alert", event: "larkfield:alert", writes: [] }).catch((err: Error) => err.message);
    expect(automation).toContain('there is no plugin "larkfield"');
    const question = task({ kind: "ask", notes: "n", decision: { title: "Which colour?", background: "The door needs paint." } });
    const { id, revision } = engine.activeDecision(question)!;
    news.replies.push({ person: "jo", decision: id, revision, text: "blue" });
    expect((await api.addPlugin(company)).plugins).toMatchObject([{ id: "larkfield", running: true, problem: null, note: expect.stringContaining("nobody logs in with it") }]);
    await until(() => engine.getDecision(id).state === "answered", "the reply from the chat");
    expect(engine.getDecision(id).answer).toMatchObject({ text: "blue", by: { kind: "person", id: "jo" } });

    const waiting = task({ kind: "wait", notes: "n", reason: "the release", check: { name: "larkfield:release", args: { version: "2.4" } } });
    await until(() => engine.getTask(waiting).state === "queued", "the release");
    task({ kind: "ask", notes: "n", decision: { title: "Which size?", background: "The door has a frame." } });
    await until(() => posted.length, "the message to the chat");
    expect(posted).toMatchObject([{ to: "jo", text: "Which size?", link: expect.stringMatching(/^https:\/\/tjorch.larkfield.example\/#\/task\/\d+$/) }]);

    const done = task({ kind: "done", result: "New prices" }, { project: "website", title: "Prices" });
    const follows = () => engine.listTasks().filter((t) => t.goal.startsWith(`Task ${done}, "Prices"`));
    await until(() => follows().length, "the task that follows");
    expect(follows()).toMatchObject([{ person: "jo", createdBy: { kind: "service", id: "larkfield" } }]);

    const waits = () => task({ kind: "wait", notes: "n", reason: "later", until: new Date(Date.now() + 3_600_000).toISOString() });
    const [woken, noted, cancelled] = [waits(), waits(), waits()];
    const below = engine.createTask({ goal: "part", agent: "a", writes: [], parentId: cancelled }, jo).id;
    news.messages.push({ id: "m1", person: "jo", task: woken, text: "now", urgent: true }, { id: "m2", person: "jo", task: noted, text: "by the way", urgent: false });
    news.cancelled.push({ person: "jo", task: cancelled, reason: "not needed" });
    const listens = await api.createAutomation({ goal: "look at the alert", event: "larkfield:alert", writes: [] });
    engine.references.link(woken, { kind: "larkfield_release", id: "2.4", state: "planned" }, jo);
    const call = (secret: string) => fetch(`${server!.url}/plugins/larkfield/news`, { method: "POST", body: "{}", headers: { "x-larkfield-signature": createHmac("sha256", secret).update("{}").digest("hex") } }).then((r) => r.status);
    expect(await call("guess")).toBe(401);
    expect(await call("s3cret")).toBe(202); // it looks at the news again
    await until(() => engine.listTasks().some((t) => t.automationId === listens.automation.id), "the task for the alert");
    expect((await api.agents()).agents.map((a) => a.name)).toContain("larkfield");
    expect([woken, noted, cancelled, below].map((id) => engine.getTask(id).state)).toEqual(["queued", "waiting", "closed", "closed"]);
    await until(() => engine.references.of(woken)[0]!.state === "live", "the state of the release");
    expect(engine.references.of(woken)).toMatchObject([{ details: { checks: "ok" } }]);
    expect(engine.getTask(below).closed).toMatchObject({ by: jo, reason: "not needed" });
  });

  it("lets everybody say for themselves whether their questions go to the chat, and remembers it", async () => {
    const { url, posted } = await web({ "/news": { released: [], replies: [], messages: [], regretted: [], cancelled: [] } });
    const { api, task } = await start({ plugin: settings(url) });
    await api.addPlugin(company);
    const page = async (method = "GET") => (await fetch(`${server!.url}/plugins/larkfield/`, { method, headers: { authorization: `Bearer ${server!.operatorToken}` } })).text();
    expect(await page()).toContain("Your questions come to the chat");
    expect(await page("POST")).toContain("Your questions do not come to the chat");
    await api.removePlugin("larkfield");
    await api.addPlugin(company);
    expect(await page()).toContain("do not come");
    task({ kind: "ask", notes: "n", decision: { title: "Which size?", background: "The door has a frame." } });
    await server!.plugins.idle();
    expect(posted).toEqual([]);
  });

  it("gives a task whose turn failed to its own agent, once", async () => {
    const { url } = await web({ "/news": { released: [], replies: [], messages: [], regretted: [], cancelled: [] } });
    const fails = { command: "false" }; // the operator's own settings for an agent come before those of a plugin
    const { api, engine } = await start({ plugin: settings(url), agents: { a: fails, larkfield: fails }, maxParallel: 1 });
    await api.addPlugin(company);
    const { task } = await api.createTask({ goal: "g", agent: "a", writes: [] });
    await until(() => engine.listTurns(task.id).length === 2 && engine.getTask(task.id).state === "waiting", "the second agent");
    await server!.plugins.idle();
    expect(engine.listTurns(task.id).map((t) => t.agent)).toEqual(["a", "larkfield"]);
    expect(engine.getTask(task.id)).toMatchObject({ state: "waiting", agent: "larkfield" });
  });

  it("chooses the account, and says who comes through the company's proxy", async () => {
    const { url: site } = await web({ "/news": { released: [], replies: [], messages: [], regretted: [], cancelled: [] } });
    const accounts = { main: { env: { LOGIN: "1" } }, workshop: { env: { LOGIN: "2" } } };
    const { api, engine, url } = await start({ plugin: settings(site), login: "larkfield", accounts, maxParallel: 2, agents: { a: { command: "true", accounts: ["main", "workshop"] } } });
    expect((await api.addPlugin(company)).plugins).toMatchObject([{ running: true, note: null }]);
    await api.createSpace({ id: "workshop", title: "Workshop", dock: engine.spaces.firstDock()!, members: ["jo"] });
    const { task } = await api.createTask({ goal: "g", space: "workshop", writes: [] });
    await until(() => engine.listTurns(task.id).length, "the turn");
    expect(engine.listTurns(task.id)[0]!.account).toBe("workshop");

    const as = async (user: string, secret: string) => {
      const res = await fetch(`${url}/api/v1/status`, { headers: { "x-larkfield-user": user, "x-larkfield-signature": createHmac("sha256", secret).update(user).digest("hex") } });
      return res.ok ? ((await res.json()) as { you: unknown }).you : res.status;
    };
    expect(await as("kim", "p")).toEqual({ kind: "person", id: "kim" });
    expect(await as("kim", "guessed")).toBe(401);
    expect(await as("", "guessed")).toBe(401);
  });
});

describe("docs/plugins.md", () => {
  const text = readFileSync(join(root, "docs/plugins.md"), "utf8");
  const lines = (code: string) => code.split("\n").map((line) => line.trim()).filter(Boolean).join("\n");
  const blocks = (language: string) => [...text.matchAll(new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm"))].map(([, code]) => lines(code!));

  it("shows only code of the examples", () => {
    const code = [first, company].flatMap((folder) => ["index.ts", "index.test.ts", "tjorch-plugin.json"].map((name) => join(folder, name))).filter((file) => !file.endsWith("company-plugin/index.test.ts")).map((file) => lines(readFileSync(file, "utf8")));
    const shown = [...blocks("ts"), ...blocks("json")];
    expect(shown.length).toBeGreaterThan(8);
    expect(shown.filter((block) => !code.some((file) => file.includes(block)))).toEqual([]);
  });

  it("explains every part of the contract", () => {
    const contract = readFileSync(join(root, "packages/plugin-api/src/index.ts"), "utf8");
    const api = /export interface PluginApi \{([\s\S]*?)\n\}/.exec(contract)![1]!;
    const parts = [...api.matchAll(/^  (\w+)[(<:]/gm)].map(([, name]) => name!);
    expect(parts).toContain("checks");
    expect(parts.filter((name) => !text.includes(`api.${name}`))).toEqual([]);
    const commands = [...contract.matchAll(/export interface (?:Task|Person)Commands[^{]*\{([\s\S]*?)\n\}/g)].flatMap(([, body]) => [...body!.matchAll(/^  (\w+)\(/gm)].map(([, name]) => name!));
    expect(commands).toEqual(expect.arrayContaining(["create", "answer"]));
    expect(commands.filter((name) => !text.includes(`\`${name}\``))).toEqual([]);
  });
});
