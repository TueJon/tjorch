import type { AccountReading, AgentConfig, OutputParser } from "./adapters/types.js";
import type { ClaimedTurn, Engine, TurnOutcome } from "./engine.js";
import { Recorder, type OutputHub } from "./output.js";
import { insist } from "./patience.js";
import { signalExitCode, supervise, type endMarked, type ProcessEnd } from "./process.js";
import type { Failure, TurnExit } from "./types.js";

/** The finished command line of a turn, as the adapter and the docks built it. */
export interface Launch {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Text for the agent's stdin: the brief. Never part of the arguments unless the agent's configuration asks for it. */
  stdin: string | null;
  parser: OutputParser;
  limits: Pick<AgentConfig, "silenceWarnMinutes" | "silenceStopMinutes" | "timeoutMinutes">;
}

export interface RunContext {
  /** File the turn's entries are appended to. */
  outputFile: string;
  /** Live watchers of the turn. */
  hub?: OutputHub;
  /** Told whenever the agent says how much of its account is used. */
  onAccount?: (said: AccountReading) => void;
  /** Grace period between SIGTERM and SIGKILL. Default 10 seconds. */
  killGraceMs?: number;
  /** For tests. */
  endProcesses?: typeof endMarked;
  log?: (message: string) => void;
}

/** Why a running agent is ended from here. */
export interface Stop {
  exit: TurnExit;
  why: string;
  failure?: Failure;
}

export interface RunningTurn {
  /** Resolves when the turn is settled in the engine. Never rejects. */
  done: Promise<void>;
  /** Ends the agent. The first reason counts. */
  interrupt(stop: Stop): void;
}

const MINUTE = 60_000;

/**
 * Runs one turn: starts the agent, turns its output into entries, watches silence, time and budget,
 * and settles the turn in the engine exactly once when the agent and all it started are gone. No
 * line an agent prints, and no moment in which the database does not answer, ends more than that.
 */
export function runTurn(engine: Engine, claim: ClaimedTurn, launch: Launch, ctx: RunContext): RunningTurn {
  const { turn, marker } = claim;
  const { parser, limits } = launch;
  const log = ctx.log ?? (() => {});
  const recorder = new Recorder(turn.id, ctx.outputFile, ctx.hub);
  const startedAt = Date.now();
  /** When it last did something. Trying the provider again and again is not that. */
  let lastSign = startedAt;
  let errorsSince = 0;
  let lastLine = "";
  let lastError = "";
  let warned = false;
  let stop: Stop | null = null;
  let leaving: NodeJS.Timeout | undefined;
  const killGraceMs = ctx.killGraceMs ?? 10_000;
  let known = ""; // what the engine has been told about session and usage

  /** Passes on what the parser has learned. If the database does not take it now, it is told again later. */
  const report = () => {
    const facts = { nativeId: parser.nativeId, usage: parser.usage, contextTokens: parser.contextTokens, quotas: parser.quotas ?? [], credits: parser.credits };
    if (JSON.stringify(facts) === known) return;
    try {
      if (facts.quotas.length || facts.credits) ctx.onAccount?.(facts);
      const { overBudget } = engine.noteProgress(turn.id, facts);
      known = JSON.stringify(facts);
      if (overBudget) interrupt({ exit: "failed", why: overBudget, failure: { kind: "budget" } });
    } catch (err) {
      log(`turn ${turn.id}: progress not stored: ${(err as Error).message}`);
    }
  };

  const agent = supervise({
    ...launch,
    marker,
    talk: !!parser.talk,
    killGraceMs,
    endProcesses: ctx.endProcesses,
    onLeft: (why) => {
      attempt(() => engine.setBlocked(claim.task.id, `the agent has ended, but not all it started: ${why}`));
      log(`turn ${turn.id} cannot be settled yet: ${why}`);
    },
    onLine(line, stream) {
      if (line.trim()) lastLine = line.trim();
      let sign = !(parser.logsApart && stream === "stderr");
      try {
        const entries = parser.line(line, stream);
        for (const entry of entries) {
          if (entry.type === "error") (errorsSince++, (lastError = entry.text));
          recorder.write(entry);
        }
        if (entries.length && entries.every((e) => e.type === "error")) sign = false;
      } catch (err) {
        recorder.write({ type: "text", text: line.slice(0, 2000), stream: "stderr" });
        log(`turn ${turn.id}: a line of the agent could not be read: ${(err as Error).message}`);
      }
      if (sign) (lastSign = Date.now()), (errorsSince = 0);
      report();
      if (parser.over && !leaving) {
        // It has nothing left to say. One that does not leave by itself is shown out; its work is done.
        agent.hangUp();
        leaving = setTimeout(() => agent.stop(), killGraceMs).unref();
      }
    },
  });
  // Later than this function returns, so that nothing the agent says meets a turn that is not there yet.
  if (parser.talk) queueMicrotask(() => attempt(() => parser.talk!((line) => agent.send(line))));
  const interrupt = (reason: Stop) => {
    if (stop) return;
    stop = reason;
    agent.stop();
  };

  const warnAfter = (limits.silenceWarnMinutes ?? 15) * MINUTE;
  const stopAfter = (limits.silenceStopMinutes ?? 30) * MINUTE;
  const timeout = (limits.timeoutMinutes ?? 24 * 60) * MINUTE;
  const watch = setInterval(
    () => {
      const silent = Date.now() - lastSign;
      if (Date.now() - startedAt >= timeout) interrupt({ exit: "failed", why: `timed out after ${timeout / MINUTE} minutes`, failure: { kind: "timeout" } });
      else if (silent >= stopAfter && errorsSince > 1) interrupt({ exit: "failed", why: `nothing but errors for ${stopAfter / MINUTE} minutes: ${lastError.slice(0, 300)}`, failure: { kind: "transient" } });
      else if (silent >= stopAfter) interrupt({ exit: "failed", why: `the agent printed nothing for ${stopAfter / MINUTE} minutes`, failure: { kind: "silence" } });
      if (silent >= warnAfter !== warned) attempt(() => engine.noteSilence(turn.id, new Date(lastSign).toISOString(), (warned = silent >= warnAfter)));
      attempt(() => parser.refresh?.());
      report();
    },
    Math.min(10_000, warnAfter / 4, stopAfter / 4, timeout / 4),
  );
  const attempt = (what: () => void) => {
    try {
      what();
    } catch (err) {
      log(`turn ${turn.id}: ${(err as Error).message}`);
    }
  };

  const done = agent.ended.then(async (end) => {
    clearInterval(watch);
    clearTimeout(leaving);
    attempt(() => parser.refresh?.());
    report();
    // The turn counts as ended only once its output is on disk, so whoever reads it next sees all of it.
    await recorder.close();
    await settle(engine, turn.id, { ...outcome(end, stop, parser, launch.command, lastError || lastLine), nativeId: parser.nativeId, usage: parser.usage, contextTokens: parser.contextTokens }, log);
    ctx.hub?.publish(turn.id, null);
  });
  return { done, interrupt };
}

/** What an ended process means for its turn. */
function outcome(end: ProcessEnd, stop: Stop | null, parser: OutputParser, command: string, lastLine: string): Pick<TurnOutcome, "exit" | "diagnostic" | "failure"> {
  if (stop) return { exit: stop.exit, diagnostic: stop.why, failure: stop.failure };
  if (end.error !== undefined) return { exit: "failed", diagnostic: `could not start "${command}": ${end.error}` };
  // What the agent itself reported (a spent quota) explains the end better than the exit code.
  if (parser.failure) return { exit: "failed", diagnostic: parser.failure.kind === "quota" ? "the account's quota is used up" : `${parser.failure.kind === "account" ? "the provider refused the login or the bill" : "the provider had trouble"}: ${lastLine.slice(0, 300)}`, failure: parser.failure };
  if (parser.over) return parser.over.error === null ? { exit: "ok" } : { exit: "failed", diagnostic: parser.over.error };
  if (end.code === 0) return parser.talk ? { exit: "failed", diagnostic: `the agent left in the middle of the conversation${lastLine ? ` — ${lastLine.slice(0, 300)}` : ""}` } : { exit: "ok" };
  // A signal nobody here sent is a kill from outside: not the task's fault.
  if (end.signal) return { exit: "failed", diagnostic: `killed from outside by ${end.signal} (exit ${signalExitCode(end.signal)})`, failure: { kind: "killed", signal: end.signal } };
  return { exit: "failed", diagnostic: `exit code ${end.code}${lastLine ? ` — ${lastLine.slice(0, 300)}` : ""}` };
}

/** Ends a turn in the engine. Until that is stored the turn keeps its place among the running ones. */
export const settle = (engine: Engine, turnId: number, outcome: TurnOutcome, log?: (message: string) => void): Promise<void> =>
  insist(`turn ${turnId} could not be settled`, () => {
    try {
      engine.endTurn(turnId, outcome);
    } catch (err) {
      engine.mend(err); // if a record is to blame, the next try succeeds
      throw err;
    }
  }, log);
