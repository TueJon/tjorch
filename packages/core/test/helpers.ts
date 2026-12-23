import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask, directoryDocks, spaceAt } from "./docks.js";
import { Engine, openDb, person, service, turnOutputFile, type ClaimedTurn, type EndTurn, type EngineOptions, type Entry, type NewTask, type TurnOutcome } from "../src/index.js";

export const jo = person("jo");
export const kim = person("kim");
export const ci = service("ci");

/** An engine on an in-memory database with a clock that moves one second per reading. */
export function setup(options: EngineOptions = {}) {
  let t = Date.parse("2026-01-01T00:00:00Z");
  const clock = { advance: (ms: number) => (t += ms), now: () => new Date(t) };
  const engine = new Engine(openDb(":memory:"), { docks: directoryDocks(), defaultAgent: "fake", holdSeconds: 0, ...options, now: () => new Date((t += 1000)) });
  engine.checkProblem = ({ name }) => (name.startsWith("test:") ? null : `no plugin provides a check named "${name}"`);
  const root = mkdtempSync(join(tmpdir(), "tjorch-engine-"));
  engine.spaces.begin(root);
  /** A real directory per name, because directories must exist. */
  const ws = (name = "ws") => (mkdirSync(join(root, name), { recursive: true }), join(root, name));
  /** All tasks live in one space, named "ws"; `directory` is the one they write in. */
  const space = spaceAt(engine, ws());
  const create = (goal = "do the thing", { directory, ...extra }: Partial<NewTask> & { directory?: string } = {}) => createTask(engine, { goal, agent: "fake", ...(extra.parentId === undefined ? { space } : {}), ...(directory ? { writes: [{ directory: ws(directory) }] } : {}), ...extra }, jo);
  /** Opens a turn the way the dispatcher does; `native` gives the session an id, as a real adapter would. */
  const claim = (taskId: number, native: string | null = "native-1"): ClaimedTurn => {
    const claimed = engine.claim(taskId, { adapter: "fake", account: "acc", cwd: engine.getTask(taskId).dock });
    if (!claimed) throw new Error(`task ${taskId} could not be claimed`);
    if (native !== null && claimed.turn.mode === "fresh") engine.noteProgress(claimed.turn.id, { nativeId: `${native}-${claimed.session.id}`, usage: null });
    return claimed;
  };
  /** Runs one whole turn that ends cleanly with `ending`. */
  const turn = (taskId: number, ending: EndTurn | null, outcome: TurnOutcome = { exit: "ok" }) => {
    const claimed = claim(taskId);
    if (ending) engine.endWith(claimed.turn.id, claimed.token, { notes: "notes", ...ending });
    engine.endTurn(claimed.turn.id, outcome);
    return claimed;
  };
  /** One clean turn after which the task is queued again and may continue its session: a hand-back a person waves through. */
  const again = (taskId: number, outcome: TurnOutcome = { exit: "ok" }) => {
    const claimed = turn(taskId, { kind: "stuck", reason: "check with a person" }, outcome);
    engine.resume(taskId, jo);
    return claimed;
  };
  const later = (ms: number) => new Date(clock.now().getTime() + ms).toISOString();
  return { engine, create, clock, ws, root, claim, turn, again, later };
}

export const usage = (inputTokens: number, outputTokens = 0, contextTokens: number | null = inputTokens) => ({ inputTokens, cachedTokens: 0, outputTokens, contextTokens });

/** What is stored of the output of a turn. */
export const readEntries = (dataDir: string, turnId: number): Entry[] => {
  const file = turnOutputFile(dataDir, turnId);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Entry) : [];
};
