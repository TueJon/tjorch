import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TjorchClient } from "@tjorch/client";
import { AgentCalls, Dispatcher, pair, Runners, type Answered, type Call, type CallOptions, type ClaimedTurn, type DispatcherOptions, type Engine, type Entry, type Prepare, type RunRecord, type Task } from "@tjorch/core";
import { Checkouts, Desk, Here, listen, Runner, RunnerRecords, runTurn, type HereOptions, type Launch, type Launcher, type RunContext, type Work } from "../src/index.js";

export type Together = Omit<DispatcherOptions, "runners"> & { maxParallel?: number; runners?: Runners } & Omit<HereOptions, "dock" | "checkouts" | "logins" | "url" | "desk"> & Partial<Pick<HereOptions, "logins">>;

/** What agents ask of a server that has room for files. */
export const callsOf = (engine: Engine, options: Partial<CallOptions> = {}): AgentCalls => new AgentCalls(engine, { full: () => null, log: () => {}, ...options });

/**
 * The desk of a runner opened to the agent of a turn that a test holds itself, with the commands of a real server behind
 * it. `line` says what gets through, and `again` sends over another connection what has no answer.
 */
export async function deskFor(engine: Engine, turnId: number, { look = async () => [], ...options }: Partial<CallOptions> & { look?: Launcher["look"] } = {}) {
  const calls = callsOf(engine, options);
  const { run, runner_id, task_id } = engine.one("select run, runner_id, task_id from turns where id = ?", turnId) as { run: string; runner_id: string; task_id: number };
  const line = { calls: (_: Call): boolean => true, answers: (_: Answered<string>): boolean => true };
  const connect = () => ({ send: (call: Call) => void (line.calls(call) && calls.take(runner_id, call, (answer) => line.answers(answer) && desk.hear(answer))) });
  let link = connect();
  const desk: Desk = new Desk({ look, send: () => desk.send(link, () => true), log: () => {} });
  const again = () => (calls.dropped(runner_id), (link = connect()), desk.send(link, () => true));
  desk.texts = engine.texts;
  desk.connected(true);
  const kept: Pick<RunRecord, "notes" | "ending"> = { notes: null, ending: null };
  const work: Work = { run, turn: turnId, task: task_id, kept: () => kept, keep: (what) => void Object.assign(kept, what) };
  const token = desk.open(work);
  const { url, close } = await listen(desk);
  const env = { TJORCH_RUNNER: url, TJORCH_TASK: String(task_id), TJORCH_TURN: String(turnId), TJORCH_TOKEN: token };
  return { url, token, close, agent: new TjorchClient({ url }).turn({ turn: turnId, token }), env, desk, caller: desk.caller(turnId, token), kept, line, again };
}

/** The runner of the server's own machine. */
export const runnerOf = (engine: Engine, { runners, launcher, records, places = 2, log }: { runners: Runners; launcher: Here; records: RunnerRecords; places?: number; log?: (message: string) => void }): Runner =>
  new Runner({
    id: engine.firstRunner(),
    records,
    dial: async () => {
      const [there, end] = pair();
      runners.accept(end, null);
      return there;
    },
    launcher,
    places,
    log,
  });

/** A dispatcher and the runner whose agents it starts, as the server puts them together; the two start and stop as one. */
export function dispatcherOf(engine: Engine, options: Together): Dispatcher & { runner: Runner; runners: Runners; connect(): Promise<void> } {
  const { accounts, log, maxParallel, runners = new Runners(engine, accounts, callsOf(engine), log) } = options;
  const records = new RunnerRecords(engine.db);
  const here = new Here({ logins: {}, ...options, dock: "", checkouts: new Checkouts(records, join(options.dataDir, "worktrees"), log), url: () => "http://127.0.0.1:0", desk: () => "" });
  const runner = runnerOf(engine, { runners, launcher: here, records, places: maxParallel, log });
  const dispatcher = new Dispatcher(engine, { ...options, runners });
  const start = dispatcher.start.bind(dispatcher);
  const stop = dispatcher.stop.bind(dispatcher);
  return Object.assign(dispatcher, {
    runner,
    runners,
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
export function runClaimed(engine: Engine, claim: ClaimedTurn, launch: Launch, options: Pick<RunContext, "recorder"> & Partial<RunContext>) {
  const { id } = claim.turn;
  const running = runTurn(launch, {
    turn: id,
    marker: markOf(claim),
    progress: ({ silentSince, ...said }) => {
      if (silentSince !== undefined) engine.noteSilence(id, silentSince && Date.now() - silentSince);
      else engine.noteProgress(id, { nativeId: null, usage: null, ...said });
    },
    account: () => {},
    hasEnding: () => engine.getTurn(id).ending !== null,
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

/** `setsid` for a shell, also on a Mac, which has no such program: a test that uses it there would find nothing left behind, and pass. */
export const SETSID = `perl -MPOSIX -e 'setsid; exec @ARGV'`;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Whether there is a process with this number. */
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** What is stored of the output of a turn. */
export const readEntries = (dataDir: string, turnId: number): Entry[] => {
  const file = join(dataDir, "turns", `${turnId}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Entry) : [];
};
