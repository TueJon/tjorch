import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { person } from "@tjorch/core";
import { serve, type Running } from "@tjorch/server";

const bin = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/tjorch");
let server: Running;
let home: string;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "tjorch-cli-rules-"));
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, maxParallel: 0, agents: { a: { command: "true" } }, log: () => {} });
});
afterEach(() => server.close());

/** What the command printed, or why it was refused. */
const tjorch = (...args: string[]): Promise<string> =>
  promisify(execFile)(bin, args, { env: { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "", TJORCH_TURN: "" } }).then((r) => r.stdout, (err: { stdout: string; stderr: string }) => err.stdout + err.stderr);

/** A question about an action, answered with yes. */
function answered(targets: string[]): number {
  const { engine } = server;
  const task = engine.createTask({ goal: "g", agent: "a", context: { ref: home }, writes: [] }, person("jo"));
  const claim = engine.claim(task.id, { adapter: "generic", account: "a", cwd: home })!;
  engine.endWith(claim.turn.id, claim.token, { kind: "ask", notes: "n", decision: { question: "Publish?", options: [{ label: "Yes", recommended: true }, { label: "No" }], action: { class: "publish", targets, facts: { lines: 3 } } } });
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
});
