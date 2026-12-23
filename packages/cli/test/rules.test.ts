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
  home = mkdtempSync(join(tmpdir(), "tjorch-cli-rules-"));
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: home }), maxParallel: 0, agents: { a: { command: "true" } }, log: () => {} });
});
afterEach(() => server.close());

/** What the command printed, or why it was refused. */
const tjorch = (...args: string[]): Promise<string> =>
  promisify(execFile)(bin, args, { env: { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "", TJORCH_TURN: "" } }).then((r) => r.stdout, (err: { stdout: string; stderr: string }) => err.stdout + err.stderr);

/** A question about an action, answered with yes. */
function answered(targets: string[]): number {
  const { engine } = server;
  const task = engine.createTask({ goal: "g", agent: "a", writes: [] }, person("jo"));
  const claim = engine.claim(task.id, { adapter: "generic", account: "a", cwd: home })!;
  engine.endWith(claim.turn.id, claim.token, { kind: "ask", notes: "n", decision: { title: "Publish?", background: "Why now.", options: [{ label: "Yes", effect: "It happens.", recommended: true }, { label: "No", effect: "It happens." }], action: { class: "publish", targets, facts: { lines: 3 } } } });
  engine.endTurn(claim.turn.id, { exit: "ok" });
  const decision = engine.activeDecision(task.id)!;
  engine.decisions.answer([{ decision: decision.id, revision: 1, option: "1" }], person("jo"));
  return decision.id;
}

describe("tjorch rule", () => {
  it("shows all a rule from an answer would allow before it allows anything", async () => {
    const id = String(answered(["releases/*"]));
    const shown = await tjorch("rule", "new", "--from", id);
    for (const text of ["publish on releases/\\* if lines=3", "for:     task 1 and what is created from it, in the name of jo", "nothing has been allowed yet; repeat the command with --yes"]) expect(shown).toContain(text);
    expect(await tjorch("rule", "list")).toContain("no rules");
    expect(await tjorch("rule", "new", "--from", id, "--yes")).toContain("rule 1 (revision 1, active)");
  });

  it("keeps every condition, and allows nothing when one cannot be kept", async () => {
    const rule = (...args: string[]) => tjorch("rule", "new", "--class", "merge", "--target", "acme/web", "--everywhere", ...args);
    expect(await rule("--if", "lines<=10", "--if", "lines>=1", "--if", "ci=green|amber")).toContain("if lines>=1 lines<=10 and ci=green|amber");
    expect(server.engine.rules.get(1).conditions).toEqual({ lines: { atLeast: 1, atMost: 10 }, ci: { oneOf: ["green", "amber"] } });
    const refused: Array<[string[], string]> = [
      [["--if", "lines<=10", "--if", "lines<=20"], 'two conditions on "lines" that cannot be one'],
      [["--if", "ci=green", "--if", "ci=red"], 'two conditions on "ci" that cannot be one'],
      [["--if", "lines<=3", "--if", "lines>=5"], '"lines" can never be at least 5 and at most 3'],
      [["--if", "lines<=few"], '"few" is not a number'],
      [["--uses", "ten"], "--uses needs a whole number"],
      [["--uses", "1", "--uses", "5"], "--uses is given twice"],
      [["--arg", "branch=main"], "--arg belongs to --premise"],
    ];
    for (const [args, why] of refused) expect(await rule(...args), args.join(" ")).toContain(why);
    expect(await tjorch("rule", "pause", "1", "--until", "+1d")).toContain("`rule pause` takes no --until");
    expect(await tjorch("rule", "revoke", "1", "2")).toContain('do not know what to do with "2"');
    expect(await tjorch("rule", "list")).toMatch(/^ +1  active [^\n]*\n$/); // one rule, unchanged
  });
});

describe("what is typed", () => {
  it("is never dropped in silence", async () => {
    expect(await tjorch("task", "new", "fix", "the", "bug")).toContain('do not know what to do with "the"');
    expect(await tjorch("task", "new", "g", "--turns", "many")).toContain("--turns needs a whole number");
    expect(await tjorch("automation", "new", "g", "--schedule", "0 8 * * *", "--catch-up", "none")).toContain("--catch-up needs a whole number");
    const task = server.engine.createTask({ goal: "g", agent: "a", writes: [] }, person("jo"));
    const { turn, token } = server.engine.claim(task.id, { adapter: "generic", account: "a", cwd: home })!;
    const inTurn = (...args: string[]) => promisify(execFile)(bin, ["turn", ...args], { env: { ...process.env, TJORCH_URL: server.url, TJORCH_TASK: String(task.id), TJORCH_TURN: String(turn.id), TJORCH_TOKEN: token } }).then((r) => r.stdout, (err: { stderr: string }) => err.stderr);
    const ask = (...args: string[]) => inTurn("ask", "Merge?", "--background", "Why now.", "--notes", "n", "--recommend", "Yes: it lands", "--option", "No: it waits", ...args);
    expect(await ask("--fact", "lines=3")).toContain("--fact belongs to --action");
    expect(await ask("--action", "merge", "--target", "x", "--fact", "lines=3", "--fact", "lines=900")).toContain('"lines" is given twice');
    expect(await inTurn("ask", "Merge?", "--background", "b", "--recommend", "Yes")).toContain('say what happens when "Yes" is chosen');
    expect(await inTurn("ask", "Merge?", "--notes", "n")).toContain('expected --background "<what this is about and why it comes now>"');
    expect(await ask("--check", "git:commit")).toContain("`turn ask` takes no --check");
    expect(server.engine.getTurn(turn.id).ending).toBeNull();
  });
});
