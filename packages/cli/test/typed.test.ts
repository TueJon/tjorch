import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { person } from "@tjorch/core";
import { serve, type Running } from "@tjorch/server";
import { directoryDocks } from "../../core/test/docks.js";

const bin = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/tjorch");
let server: Running;
let home: string;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "tjorch-cli-typed-"));
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: home }), maxParallel: 0, agents: { a: { command: "true" } }, log: () => {} });
});
afterEach(() => server.close());

/** What the command printed, or why it was refused. */
const tjorch = (...args: string[]): Promise<string> =>
  promisify(execFile)(bin, args, { env: { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "", TJORCH_TURN: "" } }).then((r) => r.stdout, (err: { stdout: string; stderr: string }) => err.stdout + err.stderr);

describe("what is typed", () => {
  it("is never dropped in silence", async () => {
    expect(await tjorch("task", "new", "fix", "the", "bug")).toContain('do not know what to do with "the"');
    expect(await tjorch("task", "new", "g", "--turns", "many")).toContain("--turns needs a whole number");
    expect(await tjorch("automation", "new", "g", "--schedule", "0 8 * * *", "--catch-up", "none")).toContain("--catch-up needs a whole number");
    const task = server.engine.createTask({ goal: "g", agent: "a", writes: [] }, person("jo"));
    expect(await tjorch("task", "stop", "1", "2")).toContain('do not know what to do with "2"');
    const { turn, token } = server.engine.claim(task.id, { adapter: "generic", account: "a", cwd: home })!;
    const inTurn = (...args: string[]) => promisify(execFile)(bin, ["turn", ...args], { env: { ...process.env, TJORCH_URL: server.url, TJORCH_TASK: String(task.id), TJORCH_TURN: String(turn.id), TJORCH_TOKEN: token } }).then((r) => r.stdout, (err: { stderr: string }) => err.stderr);
    const ask = (...args: string[]) => inTurn("ask", "Merge?", "--background", "Why now.", "--notes", "n", "--recommend", "Yes: it lands", "--option", "No: it waits", ...args);
    expect(await ask("--arg", "branch=main")).toContain("--arg belongs to --premise");
    expect(await ask("--premise", "git:commit", "--arg", "ref=a", "--arg", "ref=b")).toContain('"ref" is given twice');
    expect(await ask("--until", "+1h", "--until", "+2h")).toContain("--until is given twice");
    expect(await inTurn("ask", "Merge?", "--background", "b", "--recommend", "Yes")).toContain('say what happens when "Yes" is chosen');
    expect(await inTurn("ask", "Merge?", "--notes", "n")).toContain('expected --background "<what this is about and why it comes now>"');
    expect(await ask("--check", "git:commit")).toContain("`turn ask` takes no --check");
    expect(server.engine.getTurn(turn.id).ending).toBeNull();
  });
});
