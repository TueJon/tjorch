// Setting a machine up, as it is typed there: `tjorch setup`, `tjorch runner pair`, and the service either of them makes.
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Report } from "../src/report.js";
import { managerIn } from "./manager.js";

const bin = join(import.meta.dirname, "../bin/tjorch");
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => void (await Promise.all(ends.splice(0).map((end) => end()))));

/** A program that answers what an agent CLI is asked, as one that is logged in or not. */
const AGENT = (loggedIn: boolean) => `#!/bin/sh
case "$1" in
  --version) echo "9.9.9 (fake)" ;;
  *) echo '{"loggedIn": ${loggedIn}}'; exit ${loggedIn ? 0 : 1} ;;
esac
`;

/** Somebody's account on a machine: its home directory, and what is typed there. */
function account({ system = "linux", path = [] }: { system?: string; path?: string[] } = {}) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-setup-"));
  const dir = join(home, ".tjorch");
  const manager = managerIn(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USER: "jo", PATH: [...path, manager.bin, process.env.PATH].join(":"), NO_COLOR: "1" };
  for (const name of ["XDG_CONFIG_HOME", "TJORCH_HOME", "TJORCH_URL", "TJORCH_TASK", "TJORCH_TURN", "TJORCH_TOKEN"]) delete env[name];
  if (system !== process.platform) {
    writeFileSync(join(manager.bin, "system.mjs"), `Object.defineProperty(process, "platform", { value: "${system}" });\n`);
    env.NODE_OPTIONS = `--import=${join(manager.bin, "system.mjs")}`;
  }
  const tjorch = (...args: string[]) => new Promise<{ code: number; text: string }>((resolve) => void execFile(bin, args, { env, cwd: home }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr })).stdin!.end());
  const report = async (...args: string[]) => {
    const { code, text } = await tjorch(...args, "--json");
    return { code, ...(JSON.parse(text) as Report) };
  };
  const config = () => readFileSync(join(dir, "config.toml"), "utf8");
  const configure = (text: string) => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, "config.toml"), text));
  const change = (from: string, to: string) => configure(config().replace(from, to));
  /** Starts the server by hand and waits until it answers. */
  const serve = async () => {
    const child: ChildProcess = spawn(bin, ["serve"], { env, stdio: "ignore" });
    const gone = new Promise((resolve) => child.once("exit", resolve));
    const stop = () => (child.kill("SIGTERM"), gone);
    ends.push(stop);
    await vi.waitFor(() => expect(existsSync(join(dir, "url"))).toBe(true), 20_000);
    return stop;
  };
  ends.push(() => tjorch("service", "remove"));
  return { home, dir, env, manager, tjorch, report, config, configure, change, serve, url: () => readFileSync(join(dir, "url"), "utf8").trim() };
}

/** A directory with fake agent CLIs, to be put on a PATH. */
function agents(loggedIn = true): string {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-setup-agents-"));
  for (const name of ["claude", "codex"]) writeFileSync(join(dir, name), AGENT(loggedIn), { mode: 0o755 });
  return dir;
}

const NOTHING = { done: [], missing: [], problems: [], notes: [], next: [] };
const SERVE = { on: "this machine", run: "tjorch serve", why: expect.stringContaining("--service") };

describe("tjorch setup", () => {
  it("asks nobody without a terminal, but says which decision is missing, and has changed nothing then", async () => {
    const { home, report, tjorch } = account();
    expect(await report("setup")).toEqual({ code: 2, ok: false, layout: null, ...NOTHING, missing: [{ flag: "--agents", values: ["here", "elsewhere"], question: "Do agents also work on this machine?" }] });
    expect(await tjorch("setup")).toEqual({ code: 2, text: "Do agents also work on this machine?\n--agents here|elsewhere says it; without a terminal nobody is asked\n" });
    expect(readdirSync(home)).toEqual(["manager"]);
  });

  it("writes the configuration of a server with agents beside it, starts nothing, and says what comes next each time", async () => {
    const { dir, tjorch, report, config, change, serve } = account({ path: [agents()] });
    expect(await report("setup", "--agents", "here")).toEqual({ code: 0, ok: true, layout: "single", ...NOTHING, done: [`wrote ${dir}/config.toml`], next: [SERVE] });
    expect(readdirSync(dir)).toEqual(["config.toml"]);
    expect(config()).toContain("[agents.claude]");
    expect(await report("setup")).toEqual({ code: 0, ok: true, layout: "single", ...NOTHING, next: [SERVE] });

    change("port = 4580", "port = 0");
    const stop = await serve();
    const open = { on: "this machine", run: "tjorch open", why: expect.any(String), needsPerson: true };
    expect(await report("setup", "--agents", "here")).toEqual({ code: 0, ok: true, layout: "single", ...NOTHING, next: [open] });
    expect(await tjorch("setup")).toEqual({ code: 0, text: "next, on this machine: tjorch open\n  prints the address of the web interface, which logs you in\n" });
    await stop();
  }, 40_000);

  it("names what agents lack, and what of it only a person can do", async () => {
    const { report, tjorch } = account({ path: [agents(false)] });
    const { code, ok, problems } = await report("setup", "--agents", "here");
    expect([code, ok]).toEqual([0, true]);
    expect(problems).toEqual([
      { about: "agent claude", text: "not logged in", fix: expect.stringContaining("claude"), needsPerson: true },
      { about: "agent codex", text: "not logged in", fix: expect.stringContaining("codex"), needsPerson: true },
    ]);
    const check = await report("check");
    expect(check).toMatchObject({ code: 1, ok: false, layout: "single", problems });
    expect((await tjorch("check")).text).toContain(`agent claude: not logged in; a person does that with: ${problems[0]!.fix} (the server starts all the same)\n`);
  }, 30_000);

  it("writes for agents that run as another user who that is, and says if nothing can be run as them", async () => {
    const { config, home, manager, report } = account({ path: [agents()] });
    writeFileSync(join(manager.bin, "sudo"), '#!/bin/sh\necho "sudo: unknown user" >&2; exit 1\n', { mode: 0o755 });
    const { code, layout, problems } = await report("setup", "--agents-user", "tjorch-agent");
    expect([code, layout]).toEqual([0, "single"]);
    expect(problems).toEqual([{ about: "the user tjorch-agent", text: expect.stringContaining("see docs/separate-user.md") }]);
    expect(Object.values((parse(config()) as { agents: Record<string, { user?: string }> }).agents).map(({ user }) => user)).toEqual(["tjorch-agent", "tjorch-agent"]);
    expect(await report("setup", "--agents-user", "somebody")).toMatchObject({ code: 1, ok: false, problems: [{ about: join(home, ".tjorch/config.toml"), text: '`user = "somebody"` is missing in [agents.claude] and [agents.codex]. It is yours, and stays as it is' }] });
    expect(await report("setup", "--agents", "elsewhere", "--agents-user", "tjorch-agent")).toMatchObject({ code: 1, problems: [{ about: "this machine", text: expect.stringContaining("--agents-user is for agents on this machine") }] });
  }, 30_000);

  it("changes one line of a configuration that is there, and of what would change more it says what to write", async () => {
    const { configure, config, dir, report } = account();
    const written = '# mine\nport = 0\nrunner = false\npublicUrls = ["https://one.example.com"] # the proxy\n\n[texts]\ntaskTitle = 80\n';
    configure(written);
    expect(await report("setup", "--url", "https://one.example.com/")).toMatchObject({ code: 0, layout: "server", done: [] });
    expect(await report("setup", "--url", "https://two.example.com")).toMatchObject({ code: 0, done: [`added https://two.example.com to publicUrls in ${dir}/config.toml`] });
    expect(config()).toBe(written.replace('com"]', 'com", "https://two.example.com"]'));
    expect(await report("setup", "--agents", "here")).toMatchObject({ code: 1, ok: false, layout: "server", problems: [{ text: "`runner` says that agents only work on others. It is yours, and stays as it is" }] });
    const several = 'port = 0\nagents = {}\npublicUrls = [\n  "https://one.example.com",\n]\n';
    configure(several);
    expect(await report("setup", "--url", "https://two.example.com")).toMatchObject({ code: 1, problems: [{ text: '"https://two.example.com" is missing in `publicUrls`. It is yours, and stays as it is' }] });
    expect(config()).toBe(several);
    configure("# nothing but this\n[agents]\n");
    expect(await report("setup", "--url", "https://two.example.com")).toMatchObject({ code: 0 });
    expect(config()).toBe('# nothing but this\npublicUrls = ["https://two.example.com"]\n[agents]\n');
  }, 30_000);

  it("refuses what cannot be meant, and changes nothing", async () => {
    const { home, report, tjorch, configure, env } = account();
    expect(await report("setup", "--agents", "there")).toMatchObject({ code: 1, problems: [{ about: "this machine", text: "--agents is `here` or `elsewhere`" }] });
    expect(await report("setup", "--agents", "elsewhere", "--url", "http://tjorch.example.com")).toMatchObject({ code: 1, problems: [{ text: expect.stringContaining("would not be encrypted") }] });
    expect(readdirSync(home)).toEqual(["manager"]);
    configure("port = = 0\n");
    expect(await report("setup")).toMatchObject({ code: 1, problems: [{ text: expect.stringContaining("config.toml cannot be read") }] });
    Object.assign(env, { TJORCH_TURN: "1", TJORCH_TOKEN: "x" });
    for (const args of [["setup"], ["check"], ["service", "status"]]) expect(await tjorch(...args)).toEqual({ code: 1, text: expect.stringContaining("is for a person, not for use inside a turn") });
  }, 30_000);
});

describe("a server and its agents apart, both as services", () => {
  it("are set up without a question by what each command prints, and all of it works in the end", async () => {
    const [host, laptop] = [account(), account()];
    // The address a proxy would answer at is that of the server itself here, so it is known before the start.
    const port = await new Promise<number>((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
    const address = `http://localhost:${port}`;
    host.configure(`port = ${port}\nperson = "jo"\nrunner = false\nholdSeconds = 0\n`);
    host.manager.linger();
    const setup = ["setup", "--url", address, "--agents", "elsewhere", "--service"];
    const unit = join(host.home, ".config/systemd/user/tjorch.service");
    const first = await host.report(...setup);
    expect(first).toEqual({ code: 0, ok: true, layout: "server", ...NOTHING, done: [`added ${address} to publicUrls in ${host.dir}/config.toml`, `wrote ${unit}`, "started it as a service, which starts with this machine from now on"], next: [
      { on: "the machine with the agents", run: expect.stringMatching(new RegExp(`^tjorch runner pair ${address} ([A-Z2-9]{4}-){4}[A-Z2-9]{4}$`)), until: expect.any(String), why: "`tjorch runner invite` prints a new code" },
      { on: "this machine", run: "tjorch person invite jo", why: expect.stringContaining(address), needsPerson: true },
    ] });
    expect((await host.report("check")).problems).toEqual([
      { about: "the login", text: expect.stringContaining("nobody has set a password so far"), fix: "tjorch person invite jo", needsPerson: true },
      { about: "the agents", text: expect.stringContaining("no other one has been let in"), fix: "tjorch runner invite" },
    ]);

    laptop.configure('[agents.fake]\ncommand = "sh"\n');
    const pair = [...first.next[0]!.run.split(" ").slice(1), "--name", "laptop", "--service", "--yes"];
    const runner = join(laptop.home, ".config/systemd/user/tjorch-runner.service");
    expect(await laptop.report(...pair)).toEqual({ code: 0, ok: true, layout: "runner", ...NOTHING, done: [`paired with ${address} as "laptop"`, `wrote ${runner}`, "started it as a service, which starts with this machine from now on"], next: [{ on: "this machine", run: "loginctl enable-linger", why: expect.stringContaining("ends with your last login") }] });
    expect((await host.tjorch("runner", "list")).text).toBe("laptop: connected\n");
    expect(await laptop.tjorch("check")).toEqual({ code: 0, text: "nothing is wrong\n" });
    expect((await host.report("check")).problems).toMatchObject([{ about: "the login" }]);

    // Typed again, both are as they are, and nothing is started anew.
    laptop.manager.linger();
    expect(await laptop.report(...pair)).toEqual({ code: 0, ok: true, layout: "runner", ...NOTHING });
    expect(await host.report(...setup)).toMatchObject({ code: 0, done: [], next: [{ run: "tjorch person invite jo" }] });
    expect(host.manager.asked().filter((line) => line.startsWith("systemctl enable"))).toEqual(["systemctl enable --now tjorch.service"]);

    expect(await laptop.tjorch("service", "status")).toEqual({ code: 0, text: `${runner} runs\nwhat it says: journalctl --user -u tjorch-runner -f\nto start it anew: systemctl --user restart tjorch-runner\n` });
    expect(await laptop.tjorch("service", "remove")).toEqual({ code: 0, text: `removed ${runner}; what it ran has ended, and ${laptop.dir} is as it was\n` });
    expect(existsSync(runner)).toBe(false);
    expect(laptop.manager.log()).toMatch(/stopping running turns…\n$/);
    expect(await laptop.tjorch("service", "status")).toEqual({ code: 0, text: `there is no service for ${laptop.dir}; the \`tjorch runner pair …\` this machine was let in with makes one with --service\n` });
    expect((await host.report("check")).problems).toMatchObject([{ about: "the login" }, { about: "the agents", text: "no machine that has some is connected: laptop" }]);
    expect(await laptop.report(...pair)).toMatchObject({ code: 0, done: [`wrote ${runner}`, expect.stringContaining("started it")] }); // the code has been used by now
  }, 90_000);
});

describe("the service of a server", () => {
  const OWN = 'port = 0\nperson = "jo"\nagents = {}\n';

  it("gets the PATH of the shell, and is told to be started anew by a person when something about it has changed", async () => {
    const { configure, dir, env, home, manager, report, tjorch } = account();
    configure(OWN);
    manager.linger();
    env.PATH = `${join(home, 'a "$HOME" at 100%')}:${env.PATH}`;
    expect(await report("setup", "--service")).toMatchObject({ code: 0, ok: true, next: [{ run: "tjorch open" }] });
    const unit = join(home, ".config/systemd/user/tjorch.service");
    const pid = readFileSync(join(manager.bin, "pid"), "utf8").trim();
    expect(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").sort()).toEqual(["", `HOME=${home}`, `PATH=${env.PATH}`, `PWD=${home}`, `TJORCH_HOME=${dir}`, "USER=jo"].sort());

    env.PATH = `/opt/new:${env.PATH}`;
    expect(await report("setup", "--service")).toEqual({ code: 0, ok: true, layout: "single", ...NOTHING, done: [`wrote ${unit}`], next: [{ on: "this machine", run: "systemctl --user restart tjorch", why: expect.stringContaining("from its next start on") }] });
    expect(readFileSync(join(manager.bin, "pid"), "utf8").trim()).toBe(pid);
    expect(await report("setup", "--url", "http://localhost:4580")).toMatchObject({ done: [expect.stringContaining("added")], next: [{ run: "systemctl --user restart tjorch", why: "config.toml is read at the start" }] });
    expect((await tjorch("service", "status")).text).toContain(`${unit} runs\n`);
  }, 60_000);

  it("is not made over the file of somebody else or of another data directory, nor beside a server started by hand", async () => {
    const { configure, env, home, dir, report, serve } = account();
    configure(OWN);
    const stop = await serve();
    expect(await report("setup", "--service")).toMatchObject({ code: 1, ok: false, problems: [{ text: `tjorch runs on ${dir} already, and not as a service; \`tjorch stop\` ends it, then this can be typed again` }] });
    await stop();
    const unit = join(home, ".config/systemd/user/tjorch.service");
    mkdirSync(join(unit, ".."), { recursive: true });
    writeFileSync(unit, "[Service]\nExecStart=/usr/bin/true\n");
    expect(await report("setup", "--service")).toMatchObject({ code: 1, problems: [{ text: expect.stringMatching(/tjorch has not written it\. It stays as it is/) }] });
    expect(await report("check")).toMatchObject({ code: 0 }); // it is none of ours
    writeFileSync(unit, '# Written by tjorch\n[Service]\nEnvironment="TJORCH_HOME=/elsewhere"\n');
    expect(await report("setup", "--service")).toMatchObject({ code: 1, problems: [{ text: expect.stringContaining("is the service of another data directory") }] });
    expect(readFileSync(unit, "utf8")).toContain("/elsewhere");

    const few = join(home, "few");
    mkdirSync(few);
    for (const program of ["node", "python3", "git"]) symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${program}`], { encoding: "utf8" }).trim(), join(few, program));
    Object.assign(env, { PATH: few, XDG_CONFIG_HOME: join(home, "config") });
    expect(await report("setup", "--service")).toMatchObject({ code: 1, problems: [{ text: expect.stringContaining("there is no `systemctl` here, so nothing can be made a service") }] });
  }, 60_000);

  it("that ends right after its start says why, and goes on being looked at", async () => {
    const { configure, home, report, tjorch } = account();
    const taken = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => taken.once("listening", resolve));
    ends.push(() => new Promise((resolve) => taken.close(resolve)));
    configure(OWN.replace("port = 0", `port = ${(taken.address() as { port: number }).port}`));
    const why = "another program listens on 127.0.0.1:";
    expect(await report("setup", "--service")).toMatchObject({ code: 1, ok: false, problems: [{ about: "this machine", text: expect.stringMatching(new RegExp(`^the service has started and ended again: ${why}`)) }] });
    expect((await report("check")).problems).toEqual([{ about: "the service", text: expect.stringMatching(new RegExp(`^it is installed \\(${home}/\\S+\\) and does not run: ${why}`)) }]);
    configure(OWN);
    expect(await report("setup", "--service")).toMatchObject({ code: 0, ok: true });
    expect(await tjorch("check")).toEqual({ code: 0, text: "nothing is wrong\n" });
  }, 60_000);

  it("is one of launchd on a Mac", async () => {
    const { configure, home, manager, report, tjorch } = account({ system: "darwin" });
    configure(OWN);
    const file = join(home, "Library/LaunchAgents/tjorch.plist");
    expect(await report("setup", "--service")).toMatchObject({ code: 0, ok: true, done: [`wrote ${file}`, expect.stringContaining("started it")], notes: [expect.stringContaining("Desktop, Documents and Downloads")], next: [{ run: "tjorch open" }] });
    expect(await report("setup", "--service")).toMatchObject({ code: 0, done: [] });
    expect(await tjorch("check")).toEqual({ code: 0, text: "nothing is wrong\n" });
    expect((await tjorch("service", "status")).text).toMatch(new RegExp(`^${file} runs\nwhat it says: tail -f ${home}/Library/Logs/tjorch\\.log\nto start it anew: launchctl kickstart -k gui/\\d+/tjorch\n$`));
    expect(await tjorch("service", "remove")).toMatchObject({ code: 0 });
    expect([existsSync(file), manager.asked().at(-1)]).toEqual([false, expect.stringMatching(/^launchctl bootout gui\/\d+\/tjorch$/)]);
    expect(manager.log()).toMatch(/stopping running turns…\n$/); // and nothing that went wrong while it ended
  }, 60_000);
});
