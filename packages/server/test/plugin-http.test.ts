// What a plugin answers to browsers and to other services, and who gets that far.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TjorchClient } from "@tjorch/client";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";
import { endWith } from "../../core/test/helpers.js";

let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const temp = (name: string) => mkdtempSync(join(tmpdir(), `tjorch-plugin-http-${name}-`));

function plugin(id: string, body: string, provides = ["http"]) {
  const folder = join(temp("source"), id);
  mkdirSync(folder);
  writeFileSync(join(folder, "tjorch-plugin.json"), JSON.stringify({ id, version: "1.0.0", apiVersion: 2, main: "index.mjs", provides }));
  writeFileSync(join(folder, "index.mjs"), `export default { name: ${JSON.stringify(id)}, apiVersion: 2, register(api) { ${body} } };`);
  return folder;
}

/** A server that believes a header about who is asking, as behind a proxy. jo is the operator. */
async function start(options: Partial<ServeOptions> = {}) {
  const dataDir = options.dataDir ?? temp("data");
  const log: string[] = [];
  writeFileSync(join(dataDir, "login.mjs"), `export default { name: "login", apiVersion: 2, register(api) { api.identity.register(({ headers }) => (headers["x-login"] ? { kind: "person", id: String(headers["x-login"]) } : null)); } };`);
  server = await serve({ dataDir, port: 0, person: "jo", login: "login", plugins: ["./login.mjs"], holdSeconds: 60, docks: directoryDocks({ first: dataDir }), agents: { a: { command: "true" } }, maxParallel: 0, tickMs: 20, log: (line) => void log.push(line), pluginAnswerMs: 200, ...options });
  const { url, engine, operatorToken } = server;
  const at = async (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
    const res = await fetch(url + path, { redirect: "manual", ...init, headers });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  return { dataDir, url, engine, log, at, api: new TjorchClient({ url, token: operatorToken }) };
}
const kim = { "x-login": "kim" };

/** Says what it was asked, and takes a webhook. */
const ECHO = `
  api.http.register(({ method, path, query, headers, body, by }) => ({ body: JSON.stringify([method, path, query.get("q"), body.toString(), by, headers.cookie ?? null, headers.authorization ?? null]) }));
  api.http.webhook("in/coming", ({ path, body, headers, ...rest }) => ({ status: 202, body: path + " " + body.toString("hex") + " " + ("by" in rest) }));
`;

describe("the pages of a plugin", () => {
  it("are for people who are logged in, whom the server has identified, and only below its own name", async () => {
    const { at, api } = await start();
    expect((await api.addPlugin(plugin("echo", ECHO))).plugins).toMatchObject([{ id: "login", page: false }, { id: "echo", page: true }]);
    expect(JSON.parse((await at("/plugins/echo/a/b?q=1", { ...kim, cookie: "a=b" })).text)).toEqual(["GET", "/a/b", "1", "", { kind: "person", id: "kim" }, null, null]);
    expect(JSON.parse((await at("/plugins/echo", { ...kim })).text).slice(0, 2)).toEqual(["GET", "/"]);
    expect(JSON.parse((await at("/plugins/echo/", kim, { method: "POST", body: "x=1" })).text)).toEqual(["POST", "/", null, "x=1", { kind: "person", id: "kim" }, null, null]);
    expect(await at("/plugins/echo/")).toMatchObject({ status: 401, text: expect.stringContaining("does not know who you are") });
    expect(await at("/plugins/echo/", { accept: "text/html" })).toMatchObject({ status: 401, text: expect.stringContaining('<a href="/">Log in</a>') });
    for (const path of ["/plugins/", "/plugins/echoes/", "/plugins/login/", "/plugins/%65cho/"]) expect([path, (await at(path, kim)).status]).toEqual([path, 404]);
  });

  it("come before the web UI, whatever that has in its directory", async () => {
    const ui = temp("ui");
    mkdirSync(join(ui, "plugins/echo"), { recursive: true });
    for (const file of ["index.html", "plugins/echo/index.html", "plugins/echo/a"]) writeFileSync(join(ui, file), "the web UI");
    const { at, api } = await start({ ui });
    await api.addPlugin(plugin("echo", ECHO));
    expect((await at("/", kim)).text).toBe("the web UI");
    expect(JSON.parse((await at("/plugins/echo/a", kim)).text)[1]).toBe("/a");
    await api.removePlugin("echo");
    expect((await at("/plugins/echo/a", kim)).status).toBe(404);
  });

  it("take nothing from a page of another site, and answer only under the names of the server", async () => {
    const { at, api, url } = await start();
    await api.addPlugin(plugin("echo", ECHO));
    const post = (origin: string) => at("/plugins/echo/", { ...kim, origin }, { method: "POST" });
    expect((await post(url)).status).toBe(200);
    for (const origin of ["https://evil.example", "null"]) expect((await post(origin)).status).toBe(403);
    const elsewhere = (path: string, method = "GET") => new Promise((resolve) => request(url + path, { method, headers: { ...kim, host: "evil.example" } }, (res) => (res.resume(), resolve(res.statusCode))).end());
    expect([await elsewhere("/plugins/echo/"), await elsewhere("/plugins/echo/in/coming", "POST")]).toEqual([403, 403]);
  });

  it("are plain text that runs nothing and is in no frame, unless the plugin says otherwise", async () => {
    const { at, api } = await start();
    await api.addPlugin(plugin("page", `api.http.register(({ path }) => path === "/" ? { body: "<b>" } : { status: 201, headers: { "Content-Type": "text/html", "Content-Security-Policy": "default-src 'self'" }, body: new Uint8Array([104, 105]) });`));
    const plain = await at("/plugins/page/", kim);
    expect(plain.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(plain.headers.get("content-security-policy")).toMatch(/default-src 'none'.*form-action 'self'.*frame-ancestors 'none'/);
    expect([plain.headers.get("cache-control"), plain.headers.get("x-content-type-options")]).toEqual(["no-store", "nosniff"]);
    const own = await at("/plugins/page/own", kim);
    expect([own.status, own.text, own.headers.get("content-type"), own.headers.get("content-security-policy")]).toEqual([201, "hi", "text/html", "default-src 'self'"]);
  });

  it("have a time and a size, and a mistake tells the operator what it was and nobody else", async () => {
    const { at, api, log } = await start();
    await api.addPlugin(plugin("odd", `
      const answers = { "/slow": () => new Promise(() => {}), "/throws": () => { throw new Error("the password is x"); }, "/nothing": () => undefined, "/object": () => ({ body: { a: 1 } }), "/task": ({ by }) => ({ body: api.as(by.id).get(99).title }) };
      api.http.register((r) => answers[r.path](r));
      api.http.webhook("task", () => ({ body: api.tasks.get(99).title }));`));
    for (const path of ["slow", "throws", "nothing", "object"]) expect(await at(`/plugins/odd/${path}`, kim)).toMatchObject({ status: 500, text: expect.stringContaining('the plugin \\"odd\\" could not answer; the log of the server says why') });
    expect(log.join("\n")).toMatch(/\[odd\] did not answer GET \/plugins\/odd\/slow: .*within 0.2 seconds[^]*the password is x/);
    // As an app on a phone a page has no button to go back.
    const shown = await at("/plugins/odd/throws", { ...kim, accept: "text/html" });
    expect([shown.status, shown.headers.get("content-type")]).toEqual([500, "text/html; charset=utf-8"]);
    expect(shown.text).toMatch(/could not answer; .*<a href="\/">Back to TJorch<\/a>/);
    expect(await at("/plugins/<b>/", { ...kim, accept: "text/html" })).toMatchObject({ status: 404, text: expect.stringContaining('<a href="/">') });
    // What a command refuses, a person reads; a stranger does not.
    expect(await at("/plugins/odd/task", kim)).toMatchObject({ status: 404, text: expect.stringContaining("task 99 does not exist") });
    expect(await at("/plugins/odd/task", {}, { method: "POST" })).toMatchObject({ status: 500, text: expect.not.stringContaining("99") });
    expect(await at("/plugins/odd/slow", kim, { method: "POST", body: "x".repeat(1_000_001) })).toMatchObject({ status: 400, text: expect.stringContaining("larger than 1000 kB") });
    expect((await api.plugins()).plugins.find((p) => p.id === "odd")).toMatchObject({ running: true });
  });

  it("send a browser to the login service, and back", async () => {
    const { at, api } = await start({ login: "sso", plugins: [] });
    await api.addPlugin(plugin("sso", `api.login.register({ start: async () => ({ redirect: "https://login.example/" }), finish: async () => ({ id: "kim" }) });`, ["login"]));
    await api.addPlugin(plugin("echo", ECHO));
    const { status, headers } = await at("/plugins/echo/a?q=1", { accept: "text/html" });
    expect([status, headers.get("location")]).toEqual([302, "/api/v1/login/start?return=%2Fplugins%2Fecho%2Fa%3Fq%3D1"]);
  });

  it("are gone when the plugin is off, removed, or does not list them", async () => {
    const { at, api } = await start();
    await api.addPlugin(plugin("echo", `${ECHO} api.http.webhook("off", () => { setTimeout(() => { throw new Error("boom"); }); return {}; });`));
    const both = async () => [(await at("/plugins/echo/", kim)).status, (await at("/plugins/echo/in/coming", {}, { method: "POST" })).status];
    expect(await both()).toEqual([200, 202]);
    await at("/plugins/echo/off", {}, { method: "POST" });
    await new Promise((r) => setTimeout(r, 50));
    expect(await both()).toEqual([404, 404]);
    await api.checkPlugins("echo");
    expect(await both()).toEqual([200, 202]);
    await api.removePlugin("echo");
    expect(await both()).toEqual([404, 404]);
    expect((await api.addPlugin(plugin("sly", ECHO, []))).plugins.find((p) => p.id === "sly")!.problem).toBe('it uses "http", which its manifest does not list under provides');
    expect((await at("/plugins/sly/", kim)).status).toBe(404);
  });
});

describe("a webhook of a plugin", () => {
  it("takes the bytes as they were sent from anybody, only at its own path and only by POST", async () => {
    const { at, api } = await start();
    await api.addPlugin(plugin("echo", ECHO));
    const body = Buffer.from([0, 255, 13, 10]);
    expect(await at("/plugins/echo/in/coming", { origin: "https://forge.example" }, { method: "POST", body })).toMatchObject({ status: 202, text: "/in/coming 00ff0d0a false" });
    for (const path of ["/in/coming/more", "/in", "/in/coming/"]) expect((await at(`/plugins/echo${path}`, {}, { method: "POST" })).status).toBe(401);
    expect((await at("/plugins/echo/in/coming")).status).toBe(401);
    expect((await at("/plugins/echo/in/coming", {}, { method: "POST", body: Buffer.alloc(1_000_001) })).status).toBe(400);
    expect((await api.addPlugin(plugin("bad", `api.http.webhook("../up", () => ({}));`))).plugins.find((p) => p.id === "bad")!.problem).toContain("the path of a webhook is made of");
  });
});

describe("a plugin", () => {
  it("has a directory of its own, which stays through updates and goes only when the operator says so", async () => {
    const { api, dataDir } = await start();
    const keeps = (then = "") => plugin("keeper", `return import("node:fs").then(({ appendFileSync }) => appendFileSync(api.dataDir + "/kept", "x")); ${then}`, []);
    const file = join(dataDir, "plugin-data/keeper/kept");
    await api.addPlugin(keeps());
    await api.addPlugin(keeps("1;"));
    expect(readFileSync(file, "utf8")).toBe("xx");
    for (const directory of ["plugin-data", "plugin-data/keeper"]) expect(statSync(join(dataDir, directory)).mode & 0o777).toBe(0o700);
    await api.removePlugin("keeper");
    expect(existsSync(file)).toBe(true);
    await api.removePlugin("keeper", true); // also when the plugin is gone already
    expect(existsSync(join(dataDir, "plugin-data/keeper"))).toBe(false);
    await api.addPlugin(keeps());
    await api.removePlugin("keeper", true);
    expect(existsSync(join(dataDir, "plugin-data/keeper"))).toBe(false);
    for (const id of ["keeper", "..", "login"]) await expect(api.removePlugin(id, true)).rejects.toMatchObject({ status: 404 });
    expect(existsSync(join(dataDir, "plugin-data"))).toBe(true);
  });

  it("knows the address of the server, takes answers of a person back, and reads and says what tasks are about in the spaces it means", async () => {
    const { at, api, engine } = await start({ publicUrls: ["https://tjorch.example.com/", "https://other.example"] });
    await api.addPlugin(plugin("knows", `api.http.register(({ path, by }) => {
      const run = {
        "/url": () => api.publicUrl,
        "/back": () => api.as(by.id).takeBack([{ decision: 1, revision: 1 }])[0].result,
        "/list": () => api.references.list("pull_request").map(({ space, reference, tasks }) => [space, reference.id, reference.state, tasks.map((t) => t.id)]),
        "/open": () => api.references.list("pull_request", { state: "open", finished: true }).map(({ space }) => space),
        "/merged": () => api.tasks.updateReference({ kind: "pull_request", id: "1", state: "merged" }, ["kim"]).state,
        "/all": () => api.tasks.updateReference({ kind: "pull_request", id: "1", state: "closed" }),
      }[path];
      return { body: JSON.stringify(run()) };
    });`));
    const ask = async (path: string, who = "kim") => JSON.parse((await at(`/plugins/knows/${path}`, { "x-login": who })).text);
    expect(await ask("url")).toBe("https://tjorch.example.com");
    const create = (id: string) => engine.createTask({ goal: "g", agent: "a", writes: [] }, { kind: "person", id });
    const [mine, theirs] = [create("jo"), create("kim")];
    for (const [id, person] of [[mine.id, "jo"], [theirs.id, "kim"]] as const) engine.references.link(id, { kind: "pull_request", id: "1", state: "open" }, { kind: "person", id: person });
    expect(await ask("list")).toEqual([["kim", "1", "open", [theirs.id]], ["jo", "1", "open", [mine.id]]]);
    expect(await ask("merged")).toBe("merged");
    expect(await ask("list")).toEqual([["kim", "1", "merged", [theirs.id]], ["jo", "1", "open", [mine.id]]]);
    engine.close(mine.id, "not needed", { kind: "person", id: "jo" });
    expect([(await ask("list")).length, await ask("open")]).toEqual([1, ["jo"]]);
    expect(await ask("all")).toMatchObject({ code: "invalid_input", error: expect.stringContaining("needs the spaces that may know this") });

    const claim = engine.claim(theirs.id, { adapter: "generic", account: "a", cwd: "/" })!;
    endWith(engine, claim.turn.id, { kind: "ask", notes: "n", decision: { title: "Go on?", background: "Why now." } });
    engine.endTurn(claim.turn.id, { exit: "ok" });
    engine.decisions.answer([{ decision: 1, revision: 1, text: "yes" }], { kind: "person", id: "kim" });
    expect(await ask("back", "jo")).toMatchObject({ code: "not_found" });
    expect(await ask("back")).toBe("taken_back");
    expect(engine.getDecision(1)).toMatchObject({ state: "open", answer: null });
  });
});
