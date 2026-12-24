import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatcher, pair, Runners, type ClaimedTurn, type DispatcherOptions, type Engine, type Entry, type FromRunner, type Prepare, type Task, type ToRunner } from "@tjorch/core";
import { Checkouts, Here, Runner, RunnerRecords, runTurn, turnOutputFile, type HereOptions, type Launch, type RunContext } from "../src/index.js";

export type Together = Omit<DispatcherOptions, "services" | "runners"> & { maxParallel?: number; runners?: Runners } & Omit<HereOptions, "docks" | "checkouts" | "accountEnv" | "url">;

/** The runner of the server's own machine. */
export const runnerOf = (engine: Engine, { runners, launcher, records, places = 2, log }: { runners: Runners; launcher: Here; records: RunnerRecords; places?: number; log?: (message: string) => void }): Runner =>
  new Runner({
    id: engine.firstRunner(),
    records,
    dial: async () => {
      const [there, end] = pair<FromRunner, ToRunner>();
      runners.accept(end);
      return there;
    },
    launcher,
    places,
    log,
  });

/** A dispatcher and the runner whose agents it starts, as the server puts them together; the two start and stop as one. */
export function dispatcherOf(engine: Engine, options: Together): Dispatcher & { runner: Runner; connect(): Promise<void> } {
  const { accounts, log, maxParallel, runners = new Runners(engine, accounts, log) } = options;
  const records = new RunnerRecords(engine.db);
  const here = new Here({ ...options, docks: engine.docks, checkouts: new Checkouts(records, join(options.dataDir, "worktrees"), log), accountEnv: (account) => options.accounts.env(account), url: () => "http://127.0.0.1:0" });
  const runner = runnerOf(engine, { runners, launcher: here, records, places: maxParallel, log });
  const dispatcher = new Dispatcher(engine, { ...options, runners, services: here });
  const start = dispatcher.start.bind(dispatcher);
  const stop = dispatcher.stop.bind(dispatcher);
  return Object.assign(dispatcher, {
    runner,
    /** Only the runner, for a test that looks at one tick at a time. */
    async connect() {
      await runner.start();
      while (runners.ready().size === 0) await new Promise((r) => setTimeout(r, 5));
    },
    start: async () => void (await Promise.all([runner.start(), start()])),
    stop: async (limitMs?: number) => void (await Promise.all([stop(limitMs), runner.stop(limitMs)])),
  });
}

/** What a runner is told of a task whose worktrees it makes. */
export const placeOf = (engine: Engine, { id, parentId, writes }: Task): Pick<Prepare, "task" | "parent" | "writes"> => ({ task: engine.refOf(id), parent: parentId === null ? null : engine.refOf(parentId), writes });

/** What the processes of a turn carry. */
export const markOf = ({ run, runner }: ClaimedTurn): string => `${run}/${runner}`;

/** Runs the agent of a turn and stores what it says and what came of it, without a runner in between. */
export function runClaimed(engine: Engine, claim: ClaimedTurn, launch: Launch, options: Pick<RunContext, "outputFile"> & Partial<RunContext>) {
  const { id } = claim.turn;
  const running = runTurn(launch, {
    turn: id,
    marker: markOf(claim),
    progress: ({ silentSince, ...said }) => {
      if (silentSince !== undefined) engine.noteSilence(id, silentSince && Date.now() - silentSince);
      else engine.noteProgress(id, { nativeId: null, usage: null, ...said });
    },
    account: () => {},
    ...options,
  });
  return { ...running, done: running.done.then((outcome) => (engine.endTurn(id, outcome), outcome)) };
}

/** Writes down for the runner that it has started the agent of a turn, as one does that dies right after. Returns the mark. */
export function leaveBehind(engine: Engine, claim: ClaimedTurn): string {
  const { id, key } = engine.one("select id, key from tasks where id = ?", claim.task.id)!;
  const run = { task: { id, key }, mark: markOf(claim), places: [], resume: null, phase: "begun", at: Date.now(), nativeId: null, usage: null, contextTokens: null, silentSince: null, left: null, outcome: null };
  engine.run("insert into runner_records (kind, name, rev, body) values ('run', ?, (select coalesce(max(rev), 0) + 1 from runner_records), ?)", claim.run, JSON.stringify(run));
  return run.mark;
}

/** What is stored of the output of a turn. */
export const readEntries = (dataDir: string, turnId: number): Entry[] => {
  const file = turnOutputFile(dataDir, turnId);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Entry) : [];
};
