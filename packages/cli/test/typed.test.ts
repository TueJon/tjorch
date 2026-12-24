import { execFile, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { person } from "@tjorch/core";
import { serve, type Running } from "@tjorch/server";
import { directoryDocks } from "../../core/test/docks.js";
import { deskFor } from "../../runner/test/helpers.js";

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

describe("tjorch instructions", () => {
  it("shows all parts, and saves from an editor or a file what is based on the present text", async () => {
    const editor = join(home, "editor.sh");
    writeFileSync(editor, `#!/bin/sh\nprintf 'Tests first.\\n' >> "$2"\n`, { mode: 0o755 });
    process.env.EDITOR = `${editor} --wait`;
    expect(await tjorch("instructions", "edit", "installation")).toContain("saved as revision 1");
    delete process.env.EDITOR;
    const file = join(home, "space.md");
    writeFileSync(file, "Use the staging server.\n");
    expect(await tjorch("instructions", "save", "space", file)).toContain("--revision says which version");
    expect(await tjorch("instructions", "save", "space", file, "--revision", "0")).toContain("saved as revision 1");
    expect(await tjorch("instructions", "save", "space", file, "--revision", "0")).toContain("changed meanwhile");
    const shown = await tjorch("instructions", "show");
    for (const part of ["## How to end this turn", "# Installation (12 bytes, revision 1, by jo at", "Tests first.", "# Space jo (23 bytes", "Use the staging server."]) expect(shown).toContain(part);
    expect(await tjorch("instructions", "brief")).toContain("## Instructions\nTests first.\n\nUse the staging server.");
    writeFileSync(file, "Use nothing.");
    await tjorch("instructions", "save", "space", file, "--revision", "1");
    expect(await tjorch("instructions", "restore", "space", "1")).toContain("saved as revision 3");
    expect(await tjorch("instructions", "versions", "space")).toMatch(/revision 3[^]*staging[^]*revision 2[^]*nothing[^]*revision 1[^]*staging/);
    expect(await tjorch("instructions", "edit", "dock")).toContain('"installation" or "space"');
  });
});

describe("tjorch usage and tjorch quotas", () => {
  it("are short tables", async () => {
    expect(await tjorch("usage")).toMatch(/^from \S+ to \S+, days in UTC\nno turns\n$/);
    const { engine } = server;
    const today = new Date().toISOString().slice(0, 10);
    for (const [project, inputTokens] of [["web", 1000], [undefined, null]] as const) {
      const task = engine.createTask({ goal: "g", project, agent: "a", writes: [] }, person("jo"));
      const { turn } = engine.claim(task.id, { adapter: "generic", account: "a", cwd: home })!;
      engine.endTurn(turn.id, { exit: "failed", usage: inputTokens === null ? null : { inputTokens, cachedTokens: 900, outputTokens: 34, contextTokens: null } });
    }
    expect((await tjorch("usage", "--by", "day,project")).split("\n").slice(1)).toEqual([
      "day         project  turns  tokens  input  cached  output",
      `${today}  web          1   1,034  1,000     900      34`,
      `${today}  (none)       1       0      0       0       0`,
      "total                    2   1,034  1,000     900      34",
      "1 of the turns reported no tokens; they are not in the numbers",
      "",
    ]);
    expect(await tjorch("usage", "--by", "week")).toContain("by must be day, one of project");
    expect(await tjorch("quotas")).toMatch(/^account  window  used     starts anew  measured\na                unknown\n/);
    engine.run("insert into quotas select id, 'a', column1, column2, column3, '2026-01-01T10:30:00.000Z' from runners, (values ('5h', 0.42, '2999-01-01T00:00:00.000Z'), ('7d', 0.9, '2026-01-02T00:00:00.000Z'))");
    expect((await tjorch("quotas")).split("\n").slice(1, 3)).toEqual(["a        5h      42 %     2999-01-01 00:00  2026-01-01 10:30", "a        7d      expired  2026-01-02 00:00  2026-01-01 10:30"]);
  });
});

describe("what is typed", () => {
  it("is never dropped in silence", async () => {
    expect(await tjorch("task", "new", "fix", "the", "bug")).toContain('do not know what to do with "the"');
    expect(await tjorch("task", "new", "g", "--turns", "many")).toContain("--turns needs a whole number");
    expect(await tjorch("automation", "new", "g", "--schedule", "0 8 * * *", "--catch-up", "none")).toContain("--catch-up needs a whole number");
    const task = server.engine.createTask({ goal: "g", agent: "a", writes: [] }, person("jo"));
    expect(await tjorch("task", "stop", "1", "2")).toContain('do not know what to do with "2"');
    const { turn } = server.engine.claim(task.id, { adapter: "generic", account: "a", cwd: home })!;
    const { env, close } = await deskFor(server.engine, turn.id);
    const inTurn = (...args: string[]) => promisify(execFile)(bin, ["turn", ...args], { env: { ...process.env, ...env } }).then((r) => r.stdout, (err: { stderr: string }) => err.stderr);
    const ask = (...args: string[]) => inTurn("ask", "Merge?", "--background", "Why now.", "--notes", "n", "--recommend", "Yes: it lands", "--option", "No: it waits", ...args);
    expect(await ask("--arg", "branch=main")).toContain("--arg belongs to --premise");
    expect(await ask("--premise", "git:commit", "--arg", "ref=a", "--arg", "ref=b")).toContain('"ref" is given twice');
    expect(await ask("--until", "+1h", "--until", "+2h")).toContain("--until is given twice");
    expect(await inTurn("ask", "Merge?", "--background", "b", "--recommend", "Yes")).toContain('say what happens when "Yes" is chosen');
    expect(await inTurn("ask", "Merge?", "--notes", "n")).toContain('expected --background "<what this is about and why it comes now>"');
    expect(await ask("--check", "git:commit")).toContain("`turn ask` takes no --check");
    expect(server.engine.getTurn(turn.id).ending).toBeNull();
    await close();
  });

  it("is never dropped in silence by the commands of one word either, and a wrong value is named", async () => {
    server.engine.createTask({ goal: "g", agent: "a", writes: [] }, person("jo"));
    for (const [typed, said] of [
      ["status extra --bogus", "Unknown option '--bogus'"],
      ["status extra", 'do not know what to do with "extra"'],
      ["locks --follow", "`tjorch locks` takes no --follow"],
      ["pause for a while", 'do not know what to do with "a"'],
      ["events --after abc", '--after needs a whole number, not "abc"'],
      ["events --follow --after 1.5", '--after needs a whole number, not "1.5"'],
      ["events --task x", "expected a task id"],
      ["events --after 999", "the last event is "],
      ["task list --state finished", 'there is no state "finished"; there are queued, running, waiting, done, closed'],
      [`task attach 1 ${home}`, `"${home}" is not a file; only files can be attached`],
      ["task attach 1 nothing.txt", 'there is no file "nothing.txt"'],
    ] as const) expect([typed, await tjorch(...typed.split(" "))]).toEqual([typed, expect.stringContaining(said)]);
    expect(await tjorch("status")).not.toContain("PAUSED");
    expect(await tjorch("search", "g", "h", "--finished")).toBe("nothing found\n");
  });
});

describe("tjorch events --follow", () => {
  it("shows only the task that was asked for, and goes on from now when the server knows less than it has seen", async () => {
    const { engine } = server;
    const [one, two] = ["one", "two"].map((goal) => engine.createTask({ goal, agent: "a", writes: [] }, person("jo")));
    const child = spawn(bin, ["events", "--follow", "--task", String(two!.id), "--after", "99999"], { env: { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TURN: "" } });
    try {
      let text = "";
      for (const from of [child.stdout, child.stderr]) from.on("data", (data: Buffer) => (text += data));
      await vi.waitUntil(() => text.includes("from here on"), { timeout: 5000 });
      await vi.waitUntil(() => {
        for (const task of [one!, two!]) engine.message(task.id, `for ${task.goal}`, person("jo"));
        return text.includes("for two");
      }, { timeout: 5000 });
      expect(text).not.toContain("for one");
    } finally {
      child.kill();
    }
  });
});
