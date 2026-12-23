// A plugin runs inside the server, so only what the operator allowed runs, and a broken one stops nothing else.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TjorchClient } from "@tjorch/client";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";

let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const temp = (name: string) => mkdtempSync(join(tmpdir(), `tjorch-plugins-${name}-`));

async function start(options: Partial<ServeOptions> = {}) {
  await server?.close();
  const dataDir = options.dataDir ?? temp("data");
  server = await serve({ dataDir, port: 0, person: "jo", docks: directoryDocks({ first: dataDir }), agents: {}, tickMs: 20, log: () => {}, pluginRetryMs: 10, ...options });
  return { dataDir, engine: server.engine, api: new TjorchClient({ url: server.url, token: server.operatorToken }) };
}

/** A folder with a plugin whose `register` is `body`. */
function plugin(id: string, body: string, manifest: object = {}, folder = join(temp("source"), id)) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "tjorch-plugin.json"), JSON.stringify({ id, version: "1.0.0", apiVersion: 2, main: "index.mjs", provides: ["checks"], ...manifest }));
  writeFileSync(join(folder, "index.mjs"), `export default { name: ${JSON.stringify(id)}, apiVersion: 2, async register(api) { ${body} } };`);
  return folder;
}
const CHECK = 'api.checks.register("ready", { spaces: "*", poll: async () => ({ done: true }) });';
const one = async (api: TjorchClient, id: string) => (await api.plugins()).plugins.find((p) => p.id === id);

async function until(condition: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 10_000; !condition(); await new Promise((r) => setTimeout(r, 15))) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

describe("a plugin", () => {
  it("runs once the operator has added it, also after a restart, from a copy that is the server's own", async () => {
    const { api, dataDir, engine } = await start();
    const folder = plugin("probe", CHECK, { title: "Probes" });
    expect(await api.inspectPlugin(folder)).toMatchObject({ manifest: { id: "probe", version: "1.0.0" }, problem: null, added: null });
    expect((await api.status()).plugins).toEqual([]); // looking runs nothing
    expect((await api.addPlugin(folder)).plugins).toEqual([{ id: "probe", title: "Probes", version: "1.0.0", provides: ["checks"], source: folder, origin: "added", running: true, page: false, problem: null, note: null }]);
    expect((await api.status()).checks).toContain("probe:ready");
    expect(engine.events({ after: 0 }).at(-1)).toMatchObject({ kind: "plugin.added", actor: { kind: "person", id: "jo" }, payload: { plugin: "probe", version: "1.0.0" } });
    expect(statSync(join(dataDir, "plugins")).mode & 0o077).toBe(0);
    // What happens to the folder afterwards is another version, which nobody has allowed.
    writeFileSync(join(folder, "index.mjs"), "throw new Error('not allowed to run')");
    const again = await start({ dataDir });
    expect((await again.api.status()).plugins).toEqual(["probe"]);
    expect(await again.api.inspectPlugin(folder)).toMatchObject({ added: "1.0.0" });
    await again.api.removePlugin("probe");
    expect((await again.api.status()).checks).not.toContain("probe:ready");
    expect(readdirSync(join(dataDir, "plugins"))).toEqual([]);
    expect((await (await start({ dataDir })).api.status()).plugins).toEqual([]);
  });

  it("is replaced by a newer version when that is added, and hears events from then on", async () => {
    const { api, dataDir, engine } = await start();
    const heard = join(temp("heard"), "events");
    const body = (version: number) => `const { appendFileSync } = await import("node:fs"); api.onEvent((e) => appendFileSync(${JSON.stringify(heard)}, "${version}:" + e.kind + "\\n")); api.onStop(() => appendFileSync(${JSON.stringify(heard)}, "${version} stopped\\n"));`;
    await api.addPlugin(plugin("ear", body(1), { provides: ["events"] }));
    await api.pause("x");
    await server!.plugins.idle();
    const { plugins } = await api.addPlugin(plugin("ear", body(2), { provides: ["events"], version: "2.0.0" }));
    expect(plugins).toMatchObject([{ id: "ear", version: "2.0.0", running: true }]);
    await api.unpause();
    await server!.plugins.idle();
    const lines = readFileSync(heard, "utf8").trim().split("\n");
    const stopped = lines.indexOf("1 stopped");
    expect(lines.slice(0, stopped).every((l) => l.startsWith("1:"))).toBe(true);
    expect(lines.slice(stopped + 1).every((l) => l.startsWith("2:"))).toBe(true);
    expect(lines.at(-1)).toMatch(/^2:/);
    expect(readdirSync(join(dataDir, "plugins"))).toHaveLength(1);
    expect(engine.all("select * from plugins")).toHaveLength(1);
  });

  it("does not run when its copy is not what the operator allowed", async () => {
    const { api, dataDir } = await start();
    await api.addPlugin(plugin("probe", CHECK));
    await server!.close();
    server = undefined;
    const [copy] = readdirSync(join(dataDir, "plugins"));
    writeFileSync(join(dataDir, "plugins", copy!, "more.mjs"), "");
    expect(await one((await start({ dataDir })).api, "probe")).toMatchObject({ running: false, problem: "its files are not the ones you allowed; add it again" });
  });

  it("gets what its manifest lists and no more, and says what it needs", async () => {
    const { api } = await start({ plugin: { ready: { key: "x" } } });
    const problem = async (...given: Parameters<typeof plugin>) => (await api.addPlugin(plugin(...given))).plugins.find((p) => p.id === given[0])!.problem;
    expect(await problem("sly", `${CHECK} try { api.accounts.register(() => null); } catch {}`)).toBe('it uses "accounts", which its manifest does not list under provides');
    expect((await api.status()).checks).not.toContain("sly:ready"); // nothing of it stays
    expect(await problem("tool", CHECK, { needs: { programs: ["no-such-program"] } })).toContain('needs the program "no-such-program"');
    expect(await problem("unset", CHECK, { needs: { settings: ["key"] } })).toContain('needs the setting "key" in [plugin.unset]');
    expect(await problem("ready", CHECK, { needs: { programs: ["sh"], settings: ["key"] } })).toBeNull();
  });

  it("is refused when the manifest is not understood or the folder does not hold everything", async () => {
    const { api } = await start();
    const refusal = async (manifest: object) => (await api.inspectPlugin(plugin("odd", CHECK, manifest))).problem;
    expect(await refusal({ provides: ["cheks"] })).toContain("provides must be a list of events, checks");
    expect(await refusal({ permissions: ["all"] })).toContain('there is no "permissions"');
    expect(await refusal({ main: "../index.mjs" })).toContain("main must be a file in the folder");
    expect(await refusal({ apiVersion: 9 })).toContain("apiVersion is 9");
    expect(await refusal({ id: "../up" })).toContain("id must be");
    const linked = plugin("linked", CHECK);
    symlinkSync("/etc/hostname", join(linked, "host"));
    await expect(api.addPlugin(linked)).rejects.toMatchObject({ status: 400, message: expect.stringContaining("host is no plain file") });
    await expect(api.addPlugin("/nowhere")).rejects.toMatchObject({ status: 404 });
    expect((await api.plugins()).plugins).toEqual([]);
  });

  it("can come as a package installed in the data directory", async () => {
    const { api, dataDir } = await start();
    cpSync(plugin("probe", CHECK), join(dataDir, "node_modules", "@acme", "tjorch-probe"), { recursive: true });
    expect((await api.addPlugin("@acme/tjorch-probe")).plugins).toMatchObject([{ id: "probe", source: "@acme/tjorch-probe", running: true }]);
    await expect(api.addPlugin("@acme/other")).rejects.toThrow(/there is no package "@acme\/other"/);
  });

  it("can bring an agent; one of the same name in config.toml stays", async () => {
    const mine = { command: "mine" };
    const { api } = await start({ agents: { helper: mine } });
    await api.addPlugin(plugin("crew", 'api.agents.register("helper", { command: "theirs" }); api.agents.register("scout", { adapter: "acp", command: "scout", args: ["acp"] });', { provides: ["agents"] }));
    expect((await api.status()).agents.map((a) => [a.name, a.adapter])).toEqual([["helper", "generic"], ["scout", "acp"]]);
    expect((await api.agents()).agents).toMatchObject([{ command: "mine" }, { command: "scout" }]);
    expect((await one(api, "crew"))!.note).toBe('there is an agent "helper" already, which stays');
    await api.removePlugin("crew");
    expect((await api.status()).agents.map((a) => a.name)).toEqual(["helper"]);
  });
});

describe("a broken plugin", () => {
  it("can give a task whose turn failed to another agent, and one that waits for a person to nobody", async () => {
    const root = temp("fallback");
    const agent = (name: string, script: string) => (writeFileSync(join(root, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 }), { command: join(root, name) });
    const { api, engine } = await start({ agents: { first: agent("first", "echo 'model not found' >&2; exit 1"), second: agent("second", "exit 0") }, defaultAgent: "first" });
    const refused = join(root, "refused");
    await api.addPlugin(plugin("fallback", `
      const { appendFileSync } = await import("node:fs");
      api.onEvent(({ kind, taskId, payload }) => {
        if (kind === "turn.ended" && payload.exit === "failed") {
          try { api.tasks.assign(taskId, { agent: "third" }); } catch (err) { appendFileSync(${JSON.stringify(refused)}, err.message + "\\n"); }
          api.tasks.assign(taskId, { agent: "second" });
          api.tasks.restart(taskId);
        }
        if (kind === "task.waiting" && payload.reason.includes("without choosing")) {
          try { api.tasks.restart(taskId); } catch (err) { appendFileSync(${JSON.stringify(refused)}, err.message + "\\n"); }
        }
      });`, { provides: ["events"] }));
    const { task } = await api.createTask({ goal: "look", writes: [] });
    await until(() => engine.getTask(task.id).state === "waiting" && engine.listTurns(task.id).length === 3, "the second agent to end without an ending, twice");
    await server!.plugins.idle();
    expect(engine.listTurns(task.id).map((t) => [t.agent, t.exit])).toEqual([["first", "failed"], ["second", "ok"], ["second", "ok"]]);
    expect(readFileSync(refused, "utf8")).toMatch(/^no agent named "third"; configured: first, second\nonly a person can restart a task that waits for a person/);
  });

  it("is switched off with the reason, and the server and the others run", async () => {
    const dataDir = temp("data");
    writeFileSync(join(dataDir, "nonsense.mjs"), "export default {");
    writeFileSync(join(dataDir, "good.mjs"), `export default { name: "good", apiVersion: 2, register(api) { ${CHECK} } };`);
    writeFileSync(join(dataDir, "old.mjs"), 'export default { name: "old", apiVersion: 1, register() {} };');
    const { api, engine } = await start({ dataDir, plugins: ["./nonsense.mjs", "./gone.mjs", "./good.mjs", "./old.mjs", "./good.mjs"] });
    await api.addPlugin(plugin("throws", `${CHECK} throw new Error("no luck");`));
    const { plugins } = await api.plugins();
    expect(plugins.map((p) => [p.id, p.running])).toEqual([["./nonsense.mjs", false], ["./gone.mjs", false], ["good", true], ["./old.mjs", false], ["./good.mjs", false], ["throws", false]]);
    expect(plugins.map((p) => p.problem)).toEqual([expect.stringMatching(/./), expect.stringContaining("there is no folder"), null, "it needs plugin API 1; this tjorch provides 2", 'another plugin is named "good"', "no luck"]);
    expect((await api.status()).checks.filter((c) => !c.startsWith("git:"))).toEqual(["good:ready"]);
    expect(engine.events({ after: 0 }).filter((e) => e.kind === "plugin.off")).toHaveLength(5);
  });

  it("runs after a check once the reason is gone", async () => {
    const { api } = await start();
    const flag = join(temp("flag"), "there");
    await api.addPlugin(plugin("later", `const { existsSync } = await import("node:fs"); if (!existsSync(${JSON.stringify(flag)})) throw new Error("not yet"); ${CHECK}`));
    expect((await api.checkPlugins("later")).plugins).toMatchObject([{ running: false, problem: "not yet" }]);
    writeFileSync(flag, "");
    expect((await api.checkPlugins()).plugins).toMatchObject([{ running: true, problem: null }]);
    await expect(api.checkPlugins("nope")).rejects.toMatchObject({ status: 404 });
  });

  it("cannot do something once that waits for anything, because the rest would not be part of it", async () => {
    const { api, engine } = await start({ agents: { a: { command: "true" } } });
    const said = join(temp("said"), "said");
    await api.addPlugin(plugin("late", `
      const { appendFileSync } = await import("node:fs");
      const create = () => api.tasks.create({ goal: "g", writes: [] });
      const later = () => new Promise((resolve) => setTimeout(resolve, 10));
      for (const [key, commands] of Object.entries({ a: async () => (create(), await later(), create()), b: () => (create(), later()), c: () => create().id })) {
        try { appendFileSync(${JSON.stringify(said)}, key + ": " + api.once(key, commands) + "\\n"); } catch (err) { appendFileSync(${JSON.stringify(said)}, key + ": " + err.message + "\\n"); }
      }`, { provides: ["events"] }));
    await new Promise((r) => setTimeout(r, 100));
    expect(readFileSync(said, "utf8")).toMatch(/^a: once\("a"\) takes a function that waits for nothing.*\nb: once\("b"\) takes .*\nc: \d+\n$/);
    expect(engine.listTasks()).toHaveLength(1);
  });

  it("can do nothing any more once it is off", async () => {
    const { api, dataDir } = await start();
    await api.addPlugin(plugin("ghost", `setTimeout(() => { try { api.tasks.list(); globalThis.ghost = "still works"; } catch (err) { globalThis.ghost = err.message; } }, 100); throw new Error("no luck");`));
    await new Promise((r) => setTimeout(r, 200));
    expect((globalThis as { ghost?: string }).ghost).toBe('the plugin "ghost" is switched off');
    expect(dataDir).toBeTruthy();
  });
});

describe("a dock", () => {
  it("may bring plugins along: they are offered with what they are, and run only when added", async () => {
    const place = temp("place");
    const folder = plugin("local", CHECK, { title: "For this place" }, join(place, "tjorch-plugins", "local"));
    mkdirSync(join(place, "tjorch-plugins", "notes"));
    const { api } = await start({ docks: directoryDocks({ first: place, list: () => [place, "/no/such/place"].map((directory) => ({ id: directory, title: directory, directory, attachable: true })) }) });
    expect(await api.plugins()).toMatchObject({ plugins: [], offered: [{ source: folder, manifest: { id: "local", title: "For this place" }, problem: null, added: null }] });
    expect(await api.addPlugin(folder)).toMatchObject({ plugins: [{ id: "local", running: true }], offered: [] });
    plugin("local", `${CHECK} /* more */`, { version: "1.1.0" }, folder);
    expect((await api.plugins()).offered).toMatchObject([{ manifest: { version: "1.1.0" }, added: "1.0.0" }]);
    expect(await one(api, "local")).toMatchObject({ version: "1.0.0", running: true });
  });
});
