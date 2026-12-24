// People, plugins and agents from the command line, against a server that runs as it does for everybody.
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TjorchClient } from "@tjorch/client";
import { newKey } from "@tjorch/core";

const bin = join(import.meta.dirname, "../bin/tjorch");
let running: ChildProcess | undefined;
afterEach(async () => {
  if (!running || running.exitCode !== null) return;
  running.kill("SIGTERM");
  await new Promise((resolve) => running!.once("exit", resolve));
});

async function start(config: string) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-admin-"));
  writeFileSync(join(home, "config.toml"), `port = 0\nperson = "jo"\n${config}`);
  const env = { ...process.env, TJORCH_HOME: home, NO_COLOR: "1" };
  running = spawn(bin, ["serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  await new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => (log += chunk).includes("web UI") && resolve();
    running!.stdout!.on("data", read);
    running!.stderr!.on("data", read);
    running!.once("exit", () => reject(new Error(log)));
  });
  /** Runs `tjorch …` in the data directory. */
  const typed = (input: string, ...args: string[]) => new Promise<{ code: number; text: string }>((resolve) => execFile(bin, args, { env, cwd: home }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr })).stdin!.end(input));
  const tjorch = (...args: string[]) => typed("", ...args);
  return { home, tjorch, typed, log: () => log };
}

function plugin(home: string, body: string, provides = ["checks"]) {
  mkdirSync(join(home, "probe"), { recursive: true });
  writeFileSync(join(home, "probe/tjorch-plugin.json"), JSON.stringify({ id: "probe", version: "1.0.0", apiVersion: 2, main: "index.mjs", provides }));
  writeFileSync(join(home, "probe/index.mjs"), `export default { name: "probe", apiVersion: 2, register(api) { ${body} } };`);
}

it("a plugin is checked, added, listed and removed", async () => {
  const { home, tjorch } = await start("agents = {}");
  plugin(home, 'api.checks.register("x", { spaces: "*", poll: async () => ({ done: true }) });');
  expect(await tjorch("plugin", "list")).toEqual({ code: 0, text: "no plugins\n" });
  expect(await tjorch("plugin", "check", "./probe")).toMatchObject({ code: 0, text: expect.stringContaining("nothing is missing") });
  expect(await tjorch("plugin", "add", "./probe")).toEqual({ code: 0, text: `probe 1.0.0: running\n    provides checks; from ${join(home, "probe")}\n` });
  expect((await tjorch("plugin", "check")).code).toBe(0);
  expect(await tjorch("plugin", "remove", "probe")).toMatchObject({ code: 0, text: expect.stringContaining("probe is removed. If it has kept something") });
  expect(await tjorch("plugin", "remove", "probe", "--data")).toMatchObject({ code: 1, text: expect.stringContaining('there is no plugin "probe"') }); // nor anything it had kept
  expect((await tjorch("plugin", "add", "./nothing")).code).toBe(1);
}, 30_000);

it("a plugin that fails in a timer is switched off, and the server runs on", async () => {
  const { home, tjorch } = await start("agents = {}");
  plugin(home, 'setTimeout(() => { throw new Error("boom"); }, 50); setTimeout(() => Promise.reject(new Error("again")), 80);', []);
  await tjorch("plugin", "add", "./probe");
  await new Promise((r) => setTimeout(r, 300));
  const { code, text } = await tjorch("plugin", "list");
  expect(code).toBe(0);
  expect(text).toContain("probe 1.0.0: switched off: it failed where nobody could catch it: boom");
  expect(running!.exitCode).toBeNull();
}, 30_000);

it("a plugin that makes a mistake where nobody can catch it is switched off for it, in whatever part of it that is", async () => {
  const { home, log } = await start("agents = {}");
  const read = (name: string) => readFileSync(join(home, name), "utf8").trim();
  const api = new TjorchClient({ url: read("url"), token: read("operator-token") });
  const imports = 'const [net, http, { spawn }] = await Promise.all(["net", "http", "child_process"].map((m) => import("node:" + m)));';
  const event = (body: string) => `api.onEvent((e) => { if (e.kind === "server.paused") { ${body} } });`;
  const mistakes: Record<string, [body: string, said: string]> = {
    "a fetch nobody waits for": ['fetch("http://127.0.0.1:9/");', "fetch failed"],
    "a socket without a listener": ['net.connect(9, "127.0.0.1");', "ECONNREFUSED"],
    "a request without a listener": ['http.get("http://127.0.0.1:9/");', "ECONNREFUSED"],
    "a program that is not there": ['spawn("no-such-program");', "ENOENT"],
    "a rejection that is only a text": ['Promise.reject("just a text");', "just a text"],
    "a rejection without anything": ["Promise.reject();", "undefined"],
    "a function of Node in a timer": ['setTimeout(JSON.parse, 5, "{");', "JSON"],
    "a timer in a timer": ['setTimeout(() => setImmediate(() => { throw new Error("deep"); }), 5);', "deep"],
    "a mistake after an await": ['void (async () => { await new Promise((r) => setTimeout(r, 5)); await fetch("http://127.0.0.1:9/"); })();', "fetch failed"],
  };
  for (const [name, [body, said]] of Object.entries(mistakes)) {
    for (const [where, code] of [["register", `setTimeout(() => { ${body} }, 50);`], ["a handler", event(body)]] as const) {
      mkdirSync(join(home, "probe"), { recursive: true });
      writeFileSync(join(home, "probe/tjorch-plugin.json"), JSON.stringify({ id: "probe", version: "1.0.0", apiVersion: 2, main: "index.mjs", provides: ["events"] }));
      writeFileSync(join(home, "probe/index.mjs"), `${imports} export default { name: "probe", apiVersion: 2, register(api) { ${code} } };`);
      const added = await api.addPlugin(join(home, "probe"));
      expect([name, where, added.plugins]).toMatchObject([name, where, [{ id: "probe", running: true, problem: null }]]);
      if (where === "a handler") await api.pause("p");
      await vi.waitFor(async () => expect([name, where, (await api.plugins()).plugins]).toMatchObject([name, where, [{ running: false, problem: expect.stringContaining("it failed where nobody could catch it") }]]), { timeout: 5000 });
      expect((await api.plugins()).plugins[0]!.problem).toContain(said);
      await api.unpause();
      await api.removePlugin("probe");
    }
  }
  expect([running!.exitCode, log().match(/switched off/g)!.length]).toEqual([null, 2 * Object.keys(mistakes).length]);
}, 60_000);

it("a mistake of the server itself is not laid at the door of a plugin, not even of one that is missing or has called it", async () => {
  const home = mkdtempSync(join(tmpdir(), "tjorch-blame-"));
  writeFileSync(join(home, "p.mjs"), 'export default { name: "p", apiVersion: 2, register(api) { api.onEvent((e) => { if (e.kind === "go") api.tasks.create({ goal: "g", writes: [] }); }); } };');
  // The mistake lies in what the server does when a task is created, which the plugin asks for.
  const program = `
    const { serve } = await import(${JSON.stringify(join(import.meta.dirname, "../../server/dist/index.js"))});
    const s = await serve({ dataDir: ${JSON.stringify(home)}, port: 0, person: "jo", maxParallel: 0, plugins: ["./gone.mjs", "./p.mjs"], agents: { a: { command: "true" } }, log: (line) => console.log(line) });
    s.engine.onEvent((e) => { if (s.engine.listTasks().length) setTimeout(() => { throw new Error("our own"); }, 10); });
    s.engine.tx(() => s.engine.emit(null, null, { kind: "tjorch", id: "tjorch" }, "go", {}));
    setTimeout(() => console.log("goes on"), 3000);`;
  const { code, text } = await new Promise<{ code: unknown; text: string }>((resolve) => execFile(process.execPath, ["--input-type=module", "-e", program], { cwd: import.meta.dirname, timeout: 15_000 }, (err, stdout, stderr) => resolve({ code: err?.code, text: stdout + stderr })));
  expect(text).toContain("Error: our own");
  expect(text).not.toContain('"p" is switched off');
  expect([code, text.includes("goes on")]).toEqual([1, false]);
}, 30_000);

it("a person is invited, listed and removed", async () => {
  const { tjorch } = await start("agents = {}");
  expect((await tjorch("person", "invite", "kim", "--name", "Kim")).text).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#invitation=[\w-]+\n\nWith this link kim sets a password\. It works once, for a week\./);
  expect((await tjorch("person", "list")).text).toMatch(/^people log in with a password\nkim \(Kim\): member, has not joined, invited until \d{4}-/);
  expect((await tjorch("person", "remove", "kim")).code).toBe(0);
  expect(await tjorch("person", "remove", "kim")).toEqual({ code: 1, text: 'tjorch: there is no person "kim"\n' });
}, 30_000);

it("the operator gets a name without an invitation", async () => {
  const { tjorch } = await start("agents = {}");
  expect(await tjorch("person", "name", " Jo Berger ")).toEqual({ code: 0, text: "you are called Jo Berger now\n" });
  expect((await tjorch("person", "list")).text).toContain("\njo (Jo Berger): operator,");
  expect((await tjorch("person", "name")).code).not.toBe(0);
}, 30_000);

it("a person changes their password without it being shown", async () => {
  const { tjorch, typed } = await start("agents = {}");
  const [address, token] = (await tjorch("person", "invite", "jo")).text.split("\n")[0]!.split("/#invitation=");
  await fetch(`${address}/api/v1/login/invitation`, { method: "POST", headers: { "idempotency-key": "k" }, body: JSON.stringify({ token, password: "correct horse battery" }) });
  expect(await typed("correct horse battery\nanother password\nanother passwort\n", "person", "password")).toMatchObject({ code: 1, text: expect.stringContaining("the two new passwords are not the same") });
  expect(await typed("not the old one\nanother password\nanother password\n", "person", "password")).toMatchObject({ code: 1, text: expect.stringContaining("the old password is wrong") });
  const { code, text } = await typed("correct horse battery\nanother password\nanother password\n", "person", "password");
  expect([code, text]).toEqual([0, expect.stringContaining("the password of jo is changed")]);
  expect(text).not.toMatch(/horse|another/);
}, 30_000);

it("agents are listed with what they lack and how to add others", async () => {
  const { tjorch } = await start('[agents.none]\ncommand = "no-such-agent"\n\n[agents.echo]\ncommand = "echo"\nlistModels = ["big"]\n');
  const { text } = await tjorch("agents");
  expect(text).toContain('none: not installed: there is no program "no-such-agent"');
  expect(text).toContain("echo: ready (whether somebody is logged in cannot be asked)");
  expect(text).toContain("Gemini CLI is ");
  expect(await tjorch("agents", "echo")).toEqual({ code: 0, text: "big\n" });
}, 30_000);

it("a machine is invited, listed and revoked", async () => {
  const { tjorch } = await start("agents = {}");
  expect(await tjorch("runner", "list")).toEqual({ code: 0, text: "here: connected; part of the server\n" });
  const invited = await tjorch("runner", "invite", "--name", "laptop");
  expect(invited).toMatchObject({ code: 0, text: expect.stringMatching(/^tjorch runner pair http:\/\/127\.0\.0\.1:\d+ (\w{4}-){4}\w{4}\n\nRun this on the machine with the agents within ten minutes\./) });
  const report = JSON.parse((await tjorch("runner", "invite", "--json")).text) as { next: Array<{ run: string }> };
  expect(report).toEqual({ ok: true, layout: "single", done: [], missing: [], problems: [], notes: [], next: [{ on: "the machine with the agents", run: expect.any(String), until: expect.any(String) }] });
  const [address, code] = report.next[0]!.run.split(" ").slice(3) as [string, string];
  await new TjorchClient({ url: address }).pairRunner(code, { id: "far", key: newKey().public, name: null, host: "far.local", rev: 0, boots: [] });
  expect((await tjorch("runner", "list")).text).toBe("here: connected; part of the server; new spaces begin here\nfar.local: has not connected so far\n");
  expect(await tjorch("runner", "revoke")).toMatchObject({ code: 1, text: expect.stringContaining("needs the name of a runner") });
  expect(await tjorch("runner", "revoke", "tower")).toMatchObject({ code: 1, text: expect.stringContaining('there is no runner "tower"; there are: here, far.local') });
  expect(await tjorch("runner", "revoke", "far.local")).toMatchObject({ code: 0, text: expect.stringMatching(/^far\.local is not let in any more/) });
  expect((await tjorch("runner", "list")).text).toMatch(/\nfar\.local: revoked on \d{4}-\d\d-\d\d\n$/);
});
