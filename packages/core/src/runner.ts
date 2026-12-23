import type { AccountReading, AgentConfig, OutputParser } from "./adapters/types.js";
import type { ClaimedTurn, Engine, TurnOutcome } from "./engine.js";
import { Recorder, type OutputHub } from "./output.js";
import { insist, untilStored } from "./patience.js";
import { signalExitCode, supervise, type endMarked, type ProcessEnd } from "./process.js";
import type { Failure, TurnExit } from "./types.js";
import { inWords } from "./words.js";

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
  /** How much of the turn's output is kept. */
  maxOutputBytes?: number;
  /** For tests. */
  endProcesses?: typeof endMarked;
  log?: (message: string) => void;
}

/** Why a running agent is ended from here. */
export interface Stop {
  exit: TurnExit;
  why: string;
  raw?: string;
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
 * Milliseconds in which an agent could have done something. The clock of the machine can be set, and it goes on while the
 * machine sleeps or the server is stopped; the agent sleeps as well then. So this one counts only from one look
 * to the next, and no more than `most` for each.
 */
class AwakeClock {
  private counted = 0;
  private seen = performance.now();

  constructor(private readonly most: number) {}

  now(): number {
    return this.counted + Math.min(performance.now() - this.seen, this.most);
  }

  look(): number {
    this.counted = this.now();
    this.seen = performance.now();
    return this.counted;
  }
}

/**
 * Runs one turn: starts the agent, turns its output into entries, watches silence, time and budget,
 * and settles the turn in the engine exactly once when the agent and all it started are gone. No
 * line an agent prints, and no moment in which the database does not answer, ends more than that.
 */
export function runTurn(engine: Engine, claim: ClaimedTurn, launch: Launch, ctx: RunContext): RunningTurn {
  const { turn, marker } = claim;
  const { parser, limits } = launch;
  const log = ctx.log ?? (() => {});
  const recorder = new Recorder(turn.id, ctx.outputFile, ctx.hub, ctx.maxOutputBytes);
  const warnAfter = (limits.silenceWarnMinutes ?? 15) * MINUTE;
  const stopAfter = (limits.silenceStopMinutes ?? 30) * MINUTE;
  const timeout = (limits.timeoutMinutes ?? 24 * 60) * MINUTE;
  const every = Math.min(10_000, warnAfter / 4, stopAfter / 4, timeout / 4);
  const clock = new AwakeClock(3 * every);
  /** When it last did something. Trying the provider again and again is not that. */
  let lastSign = clock.now();
  let lastSignAt = new Date();
  let errorsSince = 0;
  let lastLine = "";
  let lastError = "";
  let warned = false;
  let stop: Stop | null = null;
  let leaving: NodeJS.Timeout | undefined;
  const killGraceMs = ctx.killGraceMs ?? 10_000;
  let known = ""; // what the engine has been told about session and usage
  let told = { nativeId: null as string | null, at: -Infinity };

  /** Passes on what the parser has learned. */
  const tell = () => {
    const facts = { nativeId: parser.nativeId, usage: parser.usage, contextTokens: parser.contextTokens, quotas: parser.quotas ?? [], credits: parser.credits };
    if (JSON.stringify(facts) === known) return;
    if (facts.quotas.length || facts.credits) ctx.onAccount?.(facts);
    const { overBudget } = engine.noteProgress(turn.id, facts);
    known = JSON.stringify(facts);
    told = { nativeId: facts.nativeId, at: performance.now() };
    if (overBudget) interrupt({ exit: "failed", why: overBudget, failure: { kind: "budget" } });
  };
  /**
   * While the agent works. If the database does not take it now, it is told again with the next line. The tokens change
   * with every message, and the whole server waits while they are written to the disk, so that happens once a second at most.
   */
  const report = () => {
    if (parser.nativeId !== told.nativeId || performance.now() - told.at >= 1000) attempt(tell);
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
    full: () => recorder.full(),
    onLine(line, stream) {
      if (line.trim()) lastLine = line.trim();
      let sign = !(parser.logsApart && stream === "stderr");
      try {
        const entries = parser.line(line, stream);
        for (const entry of entries) {
          if (entry.type === "error") (errorsSince++, (lastError = entry.text));
          recorder.write(entry);
        }
        // What it got over is not what it fails of later.
        if (sign && !entries.some((e) => e.type === "error")) lastError = "";
        if (entries.length && entries.every((e) => e.type === "error")) sign = false;
      } catch (err) {
        recorder.write({ type: "text", text: line.slice(0, 2000), stream: "stderr" });
        log(`turn ${turn.id}: a line of the agent could not be read: ${(err as Error).message}`);
      }
      if (sign) (lastSign = clock.now()), (lastSignAt = new Date()), (errorsSince = 0);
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

  const watch = setInterval(
    () => {
      const ran = clock.look();
      const silent = ran - lastSign;
      if (ran >= timeout) interrupt({ exit: "failed", why: `timed out after ${timeout / MINUTE} minutes`, failure: { kind: "timeout" } });
      else if (silent >= stopAfter && errorsSince > 1) interrupt({ exit: "failed", ...because(`nothing but errors for ${stopAfter / MINUTE} minutes`, lastError), failure: { kind: "transient" } });
      else if (silent >= stopAfter) interrupt({ exit: "failed", why: `the agent printed nothing for ${stopAfter / MINUTE} minutes`, failure: { kind: "silence" } });
      if (silent >= warnAfter !== warned) attempt(() => (engine.noteSilence(turn.id, lastSignAt.toISOString(), silent >= warnAfter), (warned = silent >= warnAfter)));
      attempt(() => parser.refresh?.());
      report();
    },
    every,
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
    await untilStored(`what turn ${turn.id} has used could not be stored`, tell, log).catch((err: Error) => log(`turn ${turn.id}: ${err.message}`));
    // The turn counts as ended only once its output is on disk, so whoever reads it next sees all of it.
    await recorder.close();
    await settle(engine, turn.id, { ...outcome(end, stop, parser, launch.command, lastError || lastLine), nativeId: parser.nativeId, usage: parser.usage, contextTokens: parser.contextTokens }, log);
    ctx.hub?.publish(turn.id, null);
  });
  return { done, interrupt };
}

/** What an ended process means for its turn. */
function outcome(end: ProcessEnd, stop: Stop | null, parser: OutputParser, command: string, said: string): Pick<TurnOutcome, "exit" | "diagnostic" | "raw" | "failure"> {
  const failed = (what: string, failure?: Failure) => {
    const { why, raw } = because(what, said);
    return { exit: "failed" as const, diagnostic: why, raw, failure };
  };
  if (stop) return { exit: stop.exit, diagnostic: stop.why, raw: stop.raw, failure: stop.failure };
  if (end.error !== undefined) return { exit: "failed", diagnostic: `could not start "${command}": ${end.error}` };
  // What the agent itself reported (a spent quota) explains the end better than the exit code.
  if (parser.failure?.kind === "quota") return { exit: "failed", diagnostic: "the account's quota is used up", failure: parser.failure };
  if (parser.failure) return failed(parser.failure.kind === "account" ? "the provider refused the login or the bill" : "the provider had trouble", parser.failure);
  if (parser.over) return parser.over.error === null ? { exit: "ok" } : { exit: "failed", diagnostic: inWords(parser.over.error) || "the agent reported an error", raw: rawOf(parser.over.error) };
  if (end.code === 0) return parser.talk ? failed("the agent left in the middle of the conversation") : { exit: "ok" };
  // A signal nobody here sent is a kill from outside: not the task's fault.
  if (end.signal) return { exit: "failed", diagnostic: `killed from outside by ${end.signal} (exit ${signalExitCode(end.signal)})`, failure: { kind: "killed", signal: end.signal } };
  return failed(`the agent ended with exit code ${end.code}`);
}

/** What happened, with the reason that was said, in one sentence, and what was said as it was if that is something else. */
function because(what: string, said: string): { why: string; raw?: string } {
  const words = inWords(said);
  return { why: words ? `${what}: ${words}` : what, raw: rawOf(said) };
}
const rawOf = (said: string): string | undefined => (said.trim() && said.trim() !== inWords(said) ? said.trim().slice(0, 4000) : undefined);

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
