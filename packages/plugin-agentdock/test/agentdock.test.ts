import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TjorchClient } from "@tjorch/client";
import type { CommandRequest, ContextRef } from "@tjorch/plugin-api";
import { serve, type Running } from "@tjorch/server";
import { agentdockProvider } from "../src/index.js";

const context = (ref: string, options: Record<string, unknown> = {}): ContextRef => ({ provider: "agentdock", ref, options });
const request = (extra: Partial<CommandRequest> = {}): CommandRequest => ({ agent: "claude", command: "claude", args: ["-p", "--resume", "abc"], mode: "headless", context: context("work"), taskId: 7, sessionId: 3, ...extra });

describe("agentdock provider", () => {
  const provider = agentdockProvider({ dock: "dock", docks: ["work", "lab"] });

  it("starts agents through `dock run`, turns and terminals alike, so that the dock's own rules apply", async () => {
    expect(await provider.command(null, request())).toEqual({
      command: "dock",
      args: ["run", "work", "--agent", "claude", "--", "-p", "--resume", "abc"],
      cwd: homedir(),
      env: { AGENTDOCK_SESSION_ID: "tjorch-3", AGENTDOCK_TIME_DISABLED: "1" },
    });
    // A person at the terminal is working time; an unattended turn is not.
    expect((await provider.command(null, request({ mode: "terminal" }))).env).toEqual({ AGENTDOCK_SESSION_ID: "tjorch-3" });
  });

  it("attaches docks and composes their MCP servers", async () => {
    const args = async (options: object) => (await provider.command(null, request({ context: context("work", { ...options }) }))).args.slice(0, -6);
    expect(await args({ with: ["lab", "ref"] })).toEqual(["run", "work", "--with", "lab", "--with", "ref", "--with-mcp"]);
    expect(await args({ with: ["lab"], mcp: false })).toEqual(["run", "work", "--with", "lab"]);
    await expect(args({ with: "lab" })).rejects.toThrow(/must be a list of dock ids/);
  });

  it("refuses to attach docks to an agent agentdock would silently start without them", async () => {
    await expect(provider.command(null, request({ command: "/opt/claude/bin/claude", context: context("work", { with: ["lab"] }) }))).rejects.toThrow(/only to the commands claude and codex/);
  });

  it("offers the configured docks", async () => {
    expect(await provider.list("jo")).toEqual([{ provider: "agentdock", ref: "work", title: "work" }, { provider: "agentdock", ref: "lab", title: "lab" }]);
  });
});

/** The installed agentdock, if there is one. These tests give it a registry and a state directory of their own. */
const installed = (() => {
  try {
    return execFileSync("dock", ["version"], { encoding: "utf8", env: { ...process.env, AGENTDOCK_DISABLE: "" } }).startsWith("agentdock");
  } catch {
    return false;
  }
})();

describe.skipIf(!installed)("with the real agentdock", () => {
  let server: Running | undefined;
  const saved = { ...process.env };
  afterEach(async () => {
    await server?.close();
    server = undefined;
    process.env = { ...saved };
  });

  /** Two docks, one of them in a path with a space, and an agent called `claude` that says how it was started. */
  function docks() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tjorch-agentdock-")));
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat >/dev/null\nprintf '{"type":"system","subtype":"init","session_id":"s1"}\\n'\necho "in $PWD as $AGENTDOCK_SESSION_ID: $*"\n`, { mode: 0o755 });
    Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, AGENTDOCK_REGISTRY: join(root, "registry.json"), AGENTDOCK_STATE_DIR: join(root, "state"), AGENTDOCK_DISABLE: "" });
    delete process.env.AGENTDOCK_SESSION_ID;
    const paths = { work: join(root, "work bench"), lab: join(root, "lab") };
    for (const [id, path] of Object.entries(paths)) {
      mkdirSync(path);
      execFileSync("git", ["init", "-q"], { cwd: path });
      execFileSync("dock", ["init", "--id", id, "--dir", path], { stdio: "pipe" });
      execFileSync("dock", ["link", id, path, "--attach", "full"], { stdio: "pipe" });
    }
    writeFileSync(join(paths.lab, ".mcp.json"), JSON.stringify({ mcpServers: { search: { command: "search-server" } } }));
    return { root, paths };
  }

  it("knows which docks there are, and passes on why one cannot be used", async () => {
    const { paths } = docks();
    const provider = agentdockProvider();
    expect(await provider.open(context("work", { with: ["lab"] }))).toEqual({ directory: paths.work });
    await expect(provider.open(context("nope"))).rejects.toThrow(/unknown dock 'nope'/);
  });

  it("runs a task in a dock whose path has a space, with an attached dock and its MCP server", async () => {
    const { root, paths } = docks();
    writeFileSync(join(root, "agentdock.mjs"), `export { default } from ${JSON.stringify(join(import.meta.dirname, "../dist/index.js"))};`);
    server = await serve({ dataDir: root, port: 0, agents: { claude: { adapter: "claude", command: "claude" } }, passEnv: ["AGENTDOCK_*"], plugins: ["./agentdock.mjs"], plugin: { agentdock: { docks: ["work"] } }, tickMs: 20, log: () => {} });
    const api = new TjorchClient({ url: server.url, token: server.operatorToken });
    expect((await api.status()).contexts).toEqual(["directory", "agentdock"]);
    const { task } = await api.createTask({ goal: "g", agent: "claude", context: { provider: "agentdock", ref: "work", options: { with: ["lab"] } }, writes: [] });
    const deadline = Date.now() + 15_000;
    while (server.engine.listTurns(task.id)[0]?.endedAt == null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
    const turn = server.engine.listTurns(task.id)[0]!;
    expect(turn).toMatchObject({ exit: "ok" });
    const said = (await api.output(turn.id)).entries.map((e) => ("text" in e ? e.text : "")).join("\n");
    expect(said).toContain(`in ${paths.work} as tjorch-${turn.sessionId}: --add-dir ${paths.lab} --mcp-config `);
    expect(said).toContain("-p --output-format stream-json --verbose");
  });
});
