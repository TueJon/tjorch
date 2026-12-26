import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TjorchClient } from "@tjorch/client";
import type { DockRequest } from "@tjorch/core";
import { AGENTDOCK_VERSION, agentdock } from "@tjorch/agentdock";
import { serve, type Running } from "../src/index.js";
import { restoreEnvironment } from "./environment.js";

let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  restoreEnvironment();
});

/** Two docks beside each other, one of them in a path with a space, and an agent called `claude` that says how it was started. */
function machine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tjorch-agentdock-")));
  const registry = join(root, "registry.json");
  const docks = agentdock({ registry });
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat >/dev/null\nprintf '{"type":"system","subtype":"init","session_id":"s1"}\\n'\necho "in $PWD as $AGENTDOCK_SESSION_ID: $* ($(command -v dock))"\n`, { mode: 0o755 });
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, AGENTDOCK_REGISTRY: registry, AGENTDOCK_STATE_DIR: join(root, "state") });
  delete process.env.AGENTDOCK_SESSION_ID;
  const dock = (...args: string[]) => execFileSync("python3", ["-B", join(docks.binDir, "dock"), ...args], { encoding: "utf8", stdio: "pipe" });
  const paths = { work: join(root, "work bench"), lab: join(root, "lab"), shut: join(root, "shut") };
  for (const [id, path] of Object.entries(paths)) {
    mkdirSync(path);
    dock("init", "--id", id, "--title", `The ${id}`, "--dir", path);
    dock("link", id, path, "--attach", id === "shut" ? "none" : "full");
  }
  writeFileSync(join(paths.lab, ".mcp.json"), JSON.stringify({ mcpServers: { search: { command: "search-server" } } }));
  return { root, registry, docks, dock, paths };
}
const request = (extra: Partial<DockRequest> = {}): DockRequest => ({ dock: "work", docks: [], command: "claude", args: ["-p", "--resume", "abc"], mode: "headless", sessionId: 3, ...extra });

describe("agentdock", () => {
  it("comes along in the version that is named", () => {
    const { dock } = machine();
    expect(dock("version")).toContain(AGENTDOCK_VERSION);
  });

  it("says what is missing on a machine without Python", async () => {
    await expect(agentdock({ python: "no-such-python" }).check()).rejects.toThrow(/tjorch needs Python 3.9 or newer as no-such-python on the PATH.*There is none/);
    await expect(agentdock().check()).resolves.toBeUndefined();
  });

  it("starts agents through `dock run`, turns and terminals alike, so that the dock's own rules apply", async () => {
    const { docks, registry, paths } = machine();
    const start = await docks.command(paths.work, request());
    expect(start).toMatchObject({ command: "python3", env: { AGENTDOCK_REGISTRY: registry, AGENTDOCK_SESSION_ID: "tjorch-3" } });
    expect(start.args.slice(2)).toEqual(["run", "work", "--agent", "claude", "--unattended", "--", "-p", "--resume", "abc"]);
    // A person at the terminal is working time; an unattended turn is not.
    expect((await docks.command(paths.work, request({ mode: "terminal" }))).args.slice(2)).toEqual(["run", "work", "--agent", "claude", "--", "-p", "--resume", "abc"]);
  });

  it("attaches docks to the agents it can do that for, and does not claim to for others", async () => {
    const { dock, docks, paths } = machine();
    const args = async (command: string, adapter?: string) => (await docks.command(paths.work, request({ command, adapter, docks: ["lab"] }))).args.slice(2, -5);
    expect(await args("claude")).toEqual(["run", "work", "--with", "lab", "--with-mcp", "--agent", "claude"]);
    expect(await args("/opt/claude-2", "claude")).toEqual(["run", "work", "--with", "lab", "--with-mcp", "--agent", "claude", "--exec", "/opt/claude-2"]);
    expect(await args("other-agent", "generic")).toEqual(["run", "work", "--agent", "other-agent"]); // it reads in its brief where they are
    // A dock that starts agents with a command of its own is told the program, as `dock run` can name no other there.
    dock("link", "work", paths.work, "--launch", "bin/start {agent}");
    expect(await args("/opt/claude-2", "claude")).toEqual(["run", "work", "--with", "lab", "--with-mcp", "--agent", "/opt/claude-2"]);
  });

  it("starts them somewhere else as well, with all the dock gives them, and does not hide that a directory is gone", async () => {
    const { root, docks } = machine();
    const place = join(root, "a worktree");
    mkdirSync(place);
    const start = async (cwd: string) => {
      const { command, args, env } = await docks.command(cwd, request({ docks: ["lab"] }));
      return execFileSync(command, args, { cwd: "/", env: { ...process.env, ...env }, input: "", encoding: "utf8", stdio: "pipe" });
    };
    const said = await start(place);
    expect(said).toContain(`in ${place} as tjorch-3: `);
    expect(said).toContain(join(root, "lab")); // it is attached
    await expect(start(join(root, "gone"))).rejects.toThrow(/--cwd is not a directory: .*gone/);
  });

  it("knows which docks there are, and passes on why one cannot be used", async () => {
    const { docks, paths } = machine();
    expect(docks.list()).toEqual([
      { id: "work", title: "The work", directory: paths.work, attachable: true },
      { id: "lab", title: "The lab", directory: paths.lab, attachable: true },
      { id: "shut", title: "The shut", directory: paths.shut, attachable: false },
    ]);
    expect(await docks.open("work", ["lab"])).toEqual({ directory: paths.work });
    await expect(docks.open("nope", [])).rejects.toThrow(/unknown dock 'nope'/);
    await expect(docks.open("work", ["shut"])).rejects.toThrow(/shut/);
  });

  it("makes the first dock once, and does not take the name of one that is there", async () => {
    const { docks, root } = machine();
    const first = join(root, "data/dock");
    expect(await docks.ensure(first)).toBe("tjorch");
    expect(readFileSync(join(first, "AGENTS.md"), "utf8")).toMatch(/^# The first dock\n/); // tjorch's text, not that of `dock init`
    writeFileSync(join(first, "AGENTS.md"), "mine\n");
    expect(await docks.ensure(first)).toBe("tjorch");
    expect(readFileSync(join(first, "AGENTS.md"), "utf8")).toBe("mine\n");
    expect(await docks.ensure(join(root, "other/dock"))).toBe("tjorch-2");
    rmSync(join(root, "data"), { recursive: true }); // whoever deletes everything to begin anew can do so
    expect(await docks.ensure(first)).toBe("tjorch");
    expect(docks.list().find((dock) => dock.id === "tjorch")?.directory).toBe(first);
  });
});

describe("a server", () => {
  const start = (root: string, dock?: string) => serve({ dataDir: join(root, "data"), dock, port: 0, person: "jo", agents: { claude: { adapter: "claude", command: "claude" } }, passEnv: ["AGENTDOCK_*"], tickMs: 20, log: () => {} });

  /** Starts, says in which dock the operator's space begins, and stops. */
  const startsIn = async (root: string, dock?: string) => {
    mkdirSync(join(root, "data"), { recursive: true });
    const running = await start(root, dock);
    const api = new TjorchClient({ url: running.url, token: running.operatorToken });
    const { spaces } = await api.spaces().finally(() => running.close());
    expect(spaces).toMatchObject([{ id: "jo", owner: "jo", members: ["jo"], docks: [] }]);
    return spaces[0]!.dock;
  };

  it("begins in the dock there is, and asks which one if there are several", async () => {
    const { root, dock } = machine();
    await expect(startsIn(root)).rejects.toThrow('say in which dock your tasks start, with dock = "<id>" in config.toml. There are: work, lab, shut');
    await expect(startsIn(root, "home")).rejects.toThrow(/there is no dock "home" on this machine/);
    expect(await startsIn(root, "lab")).toBe("lab");
    expect(await startsIn(root)).toBe("lab"); // it has been said once
    expect(existsSync(join(root, "data/dock"))).toBe(false);
    dock("link", "lab", "--unlink");
    dock("link", "shut", "--unlink");
    const other = join(root, "elsewhere");
    mkdirSync(other);
    expect(await startsIn(other)).toBe("work");
  });

  it("makes a dock only where there is none", async () => {
    const { root } = machine();
    process.env.AGENTDOCK_REGISTRY = join(root, "none-yet.json");
    for (const _ of [1, 2]) expect(await startsIn(root)).toBe("tjorch");
    expect(existsSync(join(root, "data/dock/agentdock.json"))).toBe(true);
  });

  it("runs a task in the entry dock of its space, with an attached dock and its MCP server, and with `dock` on the PATH", async () => {
    const { root, paths, docks } = machine();
    mkdirSync(join(root, "data"));
    server = await start(root, "work");
    const { engine } = server;
    const api = new TjorchClient({ url: server.url, token: server.operatorToken });
    await expect(api.createSpace({ title: "Work", dock: "work", docks: [{ id: "shut", attach: "always" }] })).rejects.toThrow(/"shut" does not let itself be attached/);
    const { space } = await api.createSpace({ title: "Work", dock: "work", docks: [{ id: "lab", attach: "always" }] });
    const { task } = await api.createTask({ goal: "g", space: space.id, writes: [] });
    const deadline = Date.now() + 15_000;
    while (engine.listTurns(task.id)[0]?.endedAt == null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
    const turn = engine.listTurns(task.id)[0]!;
    expect(turn).toMatchObject({ exit: "ok" });
    const said = (await api.output(turn.id)).entries.map((e) => ("text" in e ? e.text : "")).join("\n");
    expect(said).toContain(`in ${paths.work} as tjorch-${turn.sessionId}: --add-dir ${paths.lab} --mcp-config `);
    expect(said).toContain("-p --output-format stream-json --verbose");
    expect(said).toContain(`(${join(docks.binDir, "dock")})`);
  });
});
