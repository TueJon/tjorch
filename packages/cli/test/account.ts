import { createRequire } from "node:module";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import type { Report } from "../src/report.js";
import { managerIn } from "./manager.js";

export const bin = join(import.meta.dirname, "../bin/tjorch");
/** What is done after each test. */
export const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => void (await Promise.all(ends.splice(0).map((end) => end()))));

/** A program that answers what an agent CLI is asked, as one that is logged in or not. */
const AGENT = (loggedIn: boolean) => `#!/bin/sh
case "$1" in
  --version) echo "9.9.9 (fake)" ;;
  *) echo '{"loggedIn": ${loggedIn}}'; exit ${loggedIn ? 0 : 1} ;;
esac
`;

/**
 * Somebody's account on a machine: its home directory, and what is typed there. `first` is the text of a module that
 * every program of tjorch loads there before anything else, a service as well.
 */
export function account({ system = "linux", path = [], first = "" }: { system?: string; path?: string[]; first?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-setup-"));
  const dir = join(home, ".tjorch");
  const manager = managerIn(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USER: "jo", PATH: [...path, manager.bin, process.env.PATH].join(":"), NO_COLOR: "1" };
  // Without the registry of docks that all tests of a run share: a service starts with nothing of this environment, and both have to find the same docks.
  for (const name of ["XDG_CONFIG_HOME", "AGENTDOCK_REGISTRY", "AGENTDOCK_STATE_DIR", "TJORCH_HOME", "TJORCH_URL", "TJORCH_TASK", "TJORCH_TURN", "TJORCH_TOKEN"]) delete env[name];
  if (first) manager.preload(first);
  // On a Mac node-pty has a file for each system and takes that of the pretended one, unless it is loaded before.
  const pty = process.platform === "darwin" ? `await import(${JSON.stringify(createRequire(new URL("../../runner/package.json", import.meta.url)).resolve("node-pty"))});\n` : "";
  const other = system === process.platform ? "" : `${pty}Object.defineProperty(process, "platform", { value: "${system}" });\n`;
  if (other || first) {
    writeFileSync(join(manager.bin, "first.mjs"), other + first);
    env.NODE_OPTIONS = `--import=${join(manager.bin, "first.mjs")}`;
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
export function agents(loggedIn = true): string {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-setup-agents-"));
  for (const name of ["claude", "codex"]) writeFileSync(join(dir, name), AGENT(loggedIn), { mode: 0o755 });
  return dir;
}
