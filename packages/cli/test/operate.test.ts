// What whoever runs a server does from the command line: look before a start, copy the database, stop.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

const bin = join(import.meta.dirname, "../bin/tjorch");
let running: ChildProcess | undefined;
afterEach(async () => {
  if (running && running.exitCode === null) {
    running.kill("SIGTERM");
    await new Promise((resolve) => running!.once("exit", resolve));
  }
  running = undefined;
});

function installation(config: string) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-operate-"));
  if (config) writeFileSync(join(home, "config.toml"), `port = 0\nperson = "jo"\n${config}`);
  const env = { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TURN: "", NO_COLOR: "1" };
  const tjorch = (...args: string[]) => new Promise<{ code: number; text: string }>((resolve) => execFile(bin, args, { env, cwd: home }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, text: (stdout + stderr).trim() })));
  const start = () =>
    new Promise<void>((resolve, reject) => {
      running = spawn(bin, ["serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
      let log = "";
      const read = (chunk: Buffer) => (log += chunk).includes("web UI") && resolve();
      running.stdout!.on("data", read);
      running.stderr!.on("data", read);
      running.once("exit", () => reject(new Error(log)));
    });
  return { home, tjorch, start };
}

describe("tjorch check", () => {
  it("finds nothing wrong with a good configuration, and starts and changes nothing", async () => {
    const { home, tjorch } = installation('[agents.a]\ncommand = "sh"');
    expect(await tjorch("check")).toEqual({ code: 0, text: "nothing is wrong" });
    expect(readdirSync(home)).toEqual(["config.toml"]);
  });

  it("says which setting is wrong, in one line, as the start does", async () => {
    for (const [config, said] of [
      ["maxParalel = 3", 'tjorch: config.toml: there is no setting "maxParalel"'],
      ["maxParallel = = 3", "tjorch: config.toml cannot be read: Invalid TOML document"],
      ['[agents.a]\ncommand = "sh"\nargs = "-c"', "tjorch: config.toml: agents.a.args must be a list of texts"],
      ['publicUrls = ["tjorch.example.com"]', 'tjorch: config.toml: publicUrls has "tjorch.example.com", which is no address'],
    ]) {
      const { tjorch } = installation(config!);
      for (const command of ["check", "serve"]) {
        const { code, text } = await tjorch(command);
        expect(code).toBe(1);
        expect(text).toContain(said);
        expect(text).not.toContain("    at "); // no stack
      }
    }
    const { tjorch } = installation('dock = "nowhere"');
    expect(await tjorch("check")).toMatchObject({ code: 1, text: expect.stringMatching(/^the first dock: there is no dock "nowhere".*\nthe server would not start$/s) });
    expect(await tjorch("serve")).toMatchObject({ code: 1, text: expect.stringContaining('tjorch: there is no dock "nowhere"') });
  });

  it("says of a database it cannot use what it is and what to do, as the start does, and leaves it as it is", async () => {
    const { home, tjorch } = installation("agents = {}");
    const db = new DatabaseSync(join(home, "tjorch.db"));
    db.exec("create table tasks (id integer primary key, title text not null, workspace text not null); create table meta (key text, value text); pragma user_version = 1"); // as the first published source left it
    db.close();
    const before = readFileSync(join(home, "tjorch.db"));
    const said = "it is from the first published source of tjorch or from another program, and nothing in it can be carried over. Keep the file if you want to look something up, and start with a new data directory (TJORCH_HOME)";
    expect(await tjorch("check")).toEqual({ code: 1, text: `the database: ${said}\nthe server would not start` });
    expect(await tjorch("serve")).toEqual({ code: 1, text: expect.stringContaining(`tjorch: cannot use ${join(home, "tjorch.db")}: ${said}`) });
    expect(readFileSync(join(home, "tjorch.db"))).toEqual(before);
  });

  it("names broken plugins and agents, without which the server starts all the same", async () => {
    const { home, tjorch, start } = installation('plugins = ["./broken.mjs", "./broken.ts", "./gone.mjs"]\nlogin = "sso"\n[agents.a]\ncommand = "no-such-agent"');
    writeFileSync(join(home, "broken.mjs"), "export default {");
    writeFileSync(join(home, "broken.ts"), "export default { name: string = };");
    mkdirSync(join(home, "probe"));
    writeFileSync(join(home, "probe/tjorch-plugin.json"), JSON.stringify({ id: "probe", version: "1.0.0", apiVersion: 2, main: "index.mjs", provides: ["checks"] }));
    writeFileSync(join(home, "probe/index.mjs"), 'export default { name: "probe", apiVersion: 2, register(api) { api.checks.register("x", { spaces: "*", poll: async () => ({ done: true }) }); } };');
    await start();
    expect((await tjorch("plugin", "add", "./probe")).code).toBe(0);
    const [copy] = readdirSync(join(home, "plugins"));
    writeFileSync(join(home, "plugins", copy!, "more.mjs"), "");
    const { code, text } = await tjorch("check"); // beside the running server
    expect(code).toBe(1);
    expect(text.split("\n")).toEqual([
      'agent a: there is no program "no-such-agent" on the PATH of this shell (the server starts without it)',
      expect.stringMatching(/^plugin \.\/broken\.mjs: its module cannot be read: SyntaxError: .* \(the server starts without it\)$/),
      expect.stringMatching(/^plugin \.\/broken\.ts: its module cannot be read: .+ \(the server starts without it\)$/),
      `plugin ./gone.mjs: there is no folder ${join(home, "gone.mjs")} (the server starts without it)`,
      "plugin probe: its files are not the ones you allowed; add it again (the server starts without it)",
      'the login: config.toml names "sso", and no plugin of that name can run; nobody but the operator could log in (the server starts without it)',
      "the server would start, but not everything would work",
    ]);
  }, 30_000);
});

describe("tjorch backup", () => {
  it("copies the database of a running server, and never over a file", async () => {
    const { home, tjorch, start } = installation("agents = {}");
    expect(await tjorch("backup", "copy.db")).toMatchObject({ code: 1, text: expect.stringContaining("there is no database") });
    await start();
    expect(await tjorch("backup", "copy.db")).toEqual({ code: 0, text: join(home, "copy.db") });
    const copy = new DatabaseSync(join(home, "copy.db"), { readOnly: true });
    expect(copy.prepare("select id from spaces").all()).toEqual([{ id: "jo" }]);
    copy.close();
    expect(statSync(join(home, "copy.db")).mode & 0o077).toBe(0);
    expect(await tjorch("backup", "copy.db")).toEqual({ code: 1, text: `tjorch: ${join(home, "copy.db")} exists already` });
  }, 30_000);
});

describe("tjorch stop", () => {
  it("returns when the server is gone", async () => {
    const { tjorch, start } = installation("agents = {}");
    await start();
    const exited = new Promise((resolve) => running!.once("exit", resolve));
    expect((await tjorch("status")).text).toMatch(/^tjorch \d+\.\d+\.\d+\+[0-9a-f]{7,}(-dirty)? \(API v1\)/);
    expect(await tjorch("stop", "--when-idle", "5")).toEqual({ code: 0, text: "the server stops\nstopped" });
    expect(await exited).toBe(0);
    expect((await tjorch("stop")).text).toContain("Is `tjorch serve` running?");
  }, 30_000);
});
