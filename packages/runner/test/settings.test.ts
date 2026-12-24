/** What a server may have done on a machine is for the settings of that machine to say, and the server need not know them. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openDb, type ProbeOrder, type TerminalOrder, type TurnOrder } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { checkMachine, Checkouts, Here, openMachine, RunnerRecords, type HereOptions, type MachineOptions } from "../src/index.js";

const disk = vi.hoisted(() => ({ free: null as number | null }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, statfsSync: (path: string) => (disk.free === null ? fs.statfsSync(path) : { bavail: disk.free * 1e6, bsize: 1000 }) };
});

/** A machine with a dock, a repository somewhere else, and an agent with two accounts. */
function machine(settings: (root: string) => Partial<HereOptions>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tjorch-settings-")));
  for (const name of ["dock", "code/repo/sub", "secret"]) mkdirSync(join(root, name), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", join(root, "code/repo")]);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: join(root, "code/repo") });
  symlinkSync(join(root, "secret"), join(root, "code/way-out"));
  const dock = { id: join(root, "dock"), title: "dock", directory: join(root, "dock"), attachable: false };
  const here = new Here({
    agents: { a: { command: "true", adapter: "claude", accounts: ["one", "two"] } },
    docks: directoryDocks({ list: () => [dock] }),
    dock: dock.id,
    checkouts: new Checkouts(new RunnerRecords(openDb(":memory:")), join(root, "worktrees")),
    logins: {},
    dataDir: root,
    url: () => "",
    desk: () => "",
    ...settings(root),
  });
  const prepare = { task: { key: "k", id: 1 }, parent: null, writes: [], agent: "a", dock: dock.id, docks: [] };
  const turn = (more: Partial<TurnOrder> = {}): TurnOrder => ({ type: "start", purpose: "turn", run: "r", task: prepare.task, cwd: dock.directory, agent: "a", account: "one", model: null, resume: null, brief: "b", tokensLeft: null, locks: [], turn: { id: 1, number: 1 }, session: 1, dock: dock.id, docks: [], ...more });
  const probe: ProbeOrder = { type: "start", purpose: "probe", run: "p", agent: "a", command: ["true"], dock: dock.id, event: null };
  const terminal: TerminalOrder = { type: "start", purpose: "terminal", run: "t", account: "one", model: null, resume: "s", session: 1, ...prepare };
  return { root, here, prepare, turn, probe, terminal, at: (path: string) => `${root}/${path}` };
}
const only = (path: string) => (root: string) => ({ directories: [join(root, path)] });

describe("the directories of a machine", () => {
  it("are the only ones that can be named, by where a path really leads", async () => {
    const { here, prepare, at } = machine(only("code"));
    const outside = (path: string) => `"${at(path)}" is outside of the \`directories\` that the config.toml of its machine allows`;
    expect(await here.look([at("code/repo"), at("code/repo/sub")])).toHaveLength(2);
    await expect(here.look([at("code/new")])).rejects.toThrow("is not an existing directory");
    for (const path of ["secret", "code/../secret", "code/way-out", "code/way-out/deeper", "code/way-out/../secret", "code-of-others"]) {
      await expect(here.look([at("code/repo"), at(path)])).rejects.toThrow(outside(path));
      await expect(here.commit({ directory: at(path), ref: "main" })).rejects.toThrow(outside(path));
      await expect(here.prepare({ ...prepare, writes: [{ directory: at(path), worktree: true, base: null, git: true }] })).rejects.toThrow(outside(path));
    }
    await expect(here.look(["/"])).rejects.toThrow('"/" is outside');
    expect(existsSync(at("worktrees"))).toBe(false); // nothing was made for them
  });

  it("do not let a task into the repository around them", async () => {
    const { here, prepare, turn, at } = machine(only("code/repo/sub"));
    const directory = at("code/repo/sub");
    for (const asked of [
      () => here.look([directory]),
      () => here.commit({ directory, ref: "HEAD" }),
      () => here.unpushed("a", [directory]),
      () => here.prepare({ ...prepare, writes: [{ directory, worktree: true, base: null, git: true }] }),
      () => here.ready(turn({ cwd: directory }), "m", "t"),
    ])
      await expect(asked()).rejects.toThrow(`"${at("code/repo")}" is outside`);
  });

  it("do not keep an agent from a dock that is a part of a repository", async () => {
    const { here, turn, at } = machine((root) => ({ directories: [], docks: directoryDocks({ list: () => [{ id: "sub", title: "sub", directory: join(root, "code/repo/sub"), attachable: false }] }) }));
    await here.ready(turn({ cwd: at("code/repo/sub"), dock: "sub", docks: ["sub"] }), "m", "t");
  });

  it("leave open what the machine has set up itself: its docks, and the worktrees that are made here", async () => {
    const { here, prepare, turn, at } = machine(only("code"));
    const made = await here.prepare({ ...prepare, writes: [{ directory: at("code/repo"), worktree: true, base: null, git: true }] });
    const path = made.checkouts[0]!.path!;
    expect(path).toContain(at("worktrees"));
    expect(await here.commit({ directory: path, ref: "HEAD" })).toBeTruthy();
    expect(await here.look([at("dock")])).toHaveLength(1);
    await here.ready(turn(), "m", "t");
    await here.ready(turn({ cwd: path }), "m", "t");
    await expect(here.ready(turn({ cwd: at("secret") }), "m", "t")).rejects.toThrow(`"${at("secret")}" is outside`);
  });

  it("are all of them unless it says otherwise, and none beside its own with an empty list", async () => {
    const all = machine(() => ({}));
    expect(await all.here.look([all.at("secret"), all.at("code/repo")])).toHaveLength(2);
    const none = machine(() => ({ directories: [] }));
    await expect(none.here.look([none.at("code/repo")])).rejects.toThrow("is outside");
    expect(await none.here.look([none.at("dock")])).toHaveLength(1);
  });
});

describe("a machine", () => {
  it("starts no agent it does not have, and none on another account than the one that was named", async () => {
    const { here, turn, prepare, probe, terminal } = machine(() => ({}));
    for (const agent of ["b", "toString"]) {
      const none = `no agent named "${agent}" is configured on this machine`;
      await expect(here.ready(turn({ agent }), "m", "t")).rejects.toThrow(none);
      await expect(here.prepare({ ...prepare, agent })).rejects.toThrow(none);
      await expect(here.probe({ ...probe, agent }, "m")).rejects.toThrow(none);
      await expect(here.terminal({ ...terminal, agent }, "m")).rejects.toThrow(none);
    }
    const none = 'the agent "a" has no account "three" on this machine';
    await expect(here.ready(turn({ account: "three" }), "m", "t")).rejects.toThrow(none);
    await expect(here.terminal({ ...terminal, account: "three" }, "m")).rejects.toThrow(none);
    await expect(here.quotas("a", "three")).rejects.toThrow(none);
  });

  it("opens no terminal and runs no probe if its settings say so, and tells the server beforehand", async () => {
    const open = machine(() => ({}));
    expect([open.here.probes, open.here.agents()[0]!.opensTerminal]).toEqual([true, true]);
    await open.here.probe(open.probe, "m");
    await open.here.terminal(open.terminal, "m");
    const closed = machine(() => ({ terminals: false, probes: false }));
    expect([closed.here.probes, closed.here.agents()[0]!.opensTerminal]).toEqual([false, false]);
    await expect(closed.here.probe(closed.probe, "m")).rejects.toThrow("no probe may run on this machine (`probes` in its config.toml)");
    await expect(closed.here.terminal(closed.terminal, "m")).rejects.toThrow("no session can be opened in a terminal on this machine: `terminals` in its config.toml says so");
    expect(readdirSync(closed.root)).not.toContain("worktrees");
  });

  it("starts no turn with less room on its disk than `minFreeGb`, says so once, and goes on when there is a little more", async () => {
    const said: string[] = [];
    const { here, root } = machine(() => ({ minFreeGb: 2, log: (line) => said.push(line) }));
    const at = (free: number) => ((disk.free = free), here.short());
    try {
      expect([at(3), at(1.9), at(1), at(2.1), at(2.3), at(2.1)]).toEqual([null, "disk", "disk", "disk", null, null]);
      expect(said).toEqual([`no turn starts here: only 1.9 GB are free on the disk of ${root}; turns start again above 2 GB (minFreeGb in config.toml)`, "there is room on the disk again; turns start"]);
      disk.free = 0;
      expect(machine(() => ({})).here.short()).toBeNull(); // nobody has asked for it
    } finally {
      disk.free = null;
    }
  });

  it("does without node-pty: no session is opened in a terminal, the server hears so beforehand, and `tjorch check` says why", async () => {
    vi.doMock("node-pty", () => {
      throw new Error("it was not compiled");
    });
    try {
      const { here, terminal, root } = machine(() => ({}));
      await expect(here.terminal(terminal, "m")).rejects.toThrow("no session can be opened in a terminal on this machine: `terminals` in its config.toml says so, or node-pty is missing there");
      const settings = { agents: { a: { command: "true", adapter: "claude" } } };
      const { launcher } = (await openMachine({ ...settings, docks: directoryDocks({ list: () => [{ id: root, title: "dock", directory: root, attachable: false }] }), db: openDb(":memory:"), dataDir: root, url: () => "" } as unknown as MachineOptions)).runner["options"];
      expect(launcher.agents()[0]!.opensTerminal).toBe(false);
      const note = "no session can be opened in a terminal here: node-pty is not installed, or could not be compiled, which takes make and a C++ compiler";
      expect((await checkMachine(settings)).notes).toContain(note);
      expect((await checkMachine({ ...settings, terminals: false })).notes).not.toContain(note);
    } finally {
      vi.doUnmock("node-pty");
    }
    expect((await checkMachine({ agents: {} })).notes).toEqual([]);
  });
});
