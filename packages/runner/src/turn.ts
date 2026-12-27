import { isAbsolute, relative } from "node:path";
import { inWords, type AccountReading, type Failure, type RunOutcome, type Stop } from "@tjorch/core";
import type { AgentConfig, OutputParser } from "./adapters/types.js";
import type { Recorder } from "./output.js";
import { signalExitCode, supervise, type endMarked, type ProcessEnd } from "./process.js";
import type { Outcome, Progress, Running } from "./runner.js";

/** The finished command line of a turn, as the adapter and the docks built it. */
export interface Launch {
  command: string;
  args: string[];
  /** Where the command starts. With a program around the agent that need not be where the agent works. */
  cwd: string;
  /** Where the agent works. */
  directory: string;
  env: Record<string, string>;
  /** Text for the agent's stdin: the brief. Never part of the arguments unless the agent's configuration asks for it. */
  stdin: string | null;
  parser: OutputParser;
  limits: Pick<AgentConfig, "silenceWarnMinutes" | "silenceStopMinutes" | "timeoutMinutes">;
}

export interface RunContext {
  /** What all processes of the turn carry. */
  marker: string;
  /** Told what changes while the agent works. */
  progress(what: Progress): void;
  /** Told whenever the agent says how much of its account is used. */
  account(said: AccountReading): void;
  /** Whether the turn has an explicit ending saved by the desk. */
  hasEnding(): boolean;
  /** What the server calls the turn, for the log. */
  turn: number;
  /** Keeps what the agent prints. */
  recorder: Recorder;
  /** Grace period between SIGTERM and SIGKILL. Default 10 seconds. */
  killGraceMs?: number;
  /** For tests. */
  endProcesses?: typeof endMarked;
  log?: (message: string) => void;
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
 * Runs one turn: starts the agent, turns its output into entries, watches silence and time, and says what came of it once
 * the agent and all it started are gone. No line an agent prints ends more than that.
 */
export function runTurn(launch: Launch, ctx: RunContext): Running {
  const { turn, recorder } = ctx;
  const { parser, limits } = launch;
  const log = ctx.log ?? (() => {});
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
  let finishing: NodeJS.Timeout | undefined;
  let cleaningUp = false;
  const hasFinished = () => parser.completed === true && !parser.failure && ctx.hasEnding();
  const killGraceMs = ctx.killGraceMs ?? 10_000;
  let known = { progress: "", account: "" }; // what has been told already
  let told = { nativeId: null as string | null, at: -Infinity };

  /** Passes on what the parser has learned. What it knows of the turn itself goes with the end of one that is over. */
  const tell = (over = false) => {
    const { nativeId } = parser;
    const facts = { nativeId, usage: parser.usage, contextTokens: parser.contextTokens };
    const said = { quotas: parser.quotas ?? [], credits: parser.credits };
    const now = { progress: JSON.stringify(facts), account: JSON.stringify(said) };
    if (now.account !== known.account && (said.quotas.length || said.credits)) ctx.account(said);
    if (!over && now.progress !== known.progress) ctx.progress(facts);
    known = now;
    told = { nativeId, at: performance.now() };
  };
  /**
   * While the agent works. The tokens change with every message, and everything else waits while they are written to the
   * disk, by the runner and then by the server, so that happens every two seconds at most.
   */
  const report = () => {
    if (parser.nativeId !== told.nativeId || performance.now() - told.at >= 2000) tell();
  };

  const agent = supervise({
    ...launch,
    marker: ctx.marker,
    talk: !!parser.talk,
    killGraceMs,
    endProcesses: ctx.endProcesses,
    onLeft: (why) => {
      ctx.progress({ left: why });
      log(`turn ${turn} has not ended yet, although its agent has: ${why}`);
    },
    full: () => recorder.full(),
    onLine(line, stream) {
      if (line.trim()) lastLine = line.trim();
      let sign = !(parser.logsApart && stream === "stderr");
      try {
        const entries = parser.line(line, stream);
        for (const entry of entries) {
          if (entry.type === "error") (errorsSince++, (lastError = entry.text));
          recorder.write(entry.type === "patch" ? { ...entry, files: entry.files.map((f) => ({ ...f, path: inside(launch.directory, f.path) })) } : entry);
        }
        // What it got over is not what it fails of later.
        if (sign && !entries.some((e) => e.type === "error")) lastError = "";
        if (entries.length && entries.every((e) => e.type === "error")) sign = false;
      } catch (err) {
        recorder.write({ type: "text", text: line.slice(0, 2000), stream: "stderr" });
        log(`turn ${turn}: a line of the agent could not be read: ${(err as Error).message}`);
      }
      if (sign) (lastSign = clock.now()), (lastSignAt = new Date()), (errorsSince = 0);
      report();
      finishIfReady();
      if (parser.over && !leaving) {
        // It has nothing left to say. One that does not leave by itself is shown out; its work is done.
        agent.hangUp();
        leaving = setTimeout(() => agent.stop(), killGraceMs).unref();
      }
    },
  });
  const finishIfReady = () => {
    if (stop || !hasFinished()) {
      clearTimeout(finishing);
      finishing = undefined;
    } else if (!finishing && !cleaningUp) {
      // The CLI has delivered its result. Give it time to leave, then clean up what keeps it alive.
      finishing = setTimeout(() => {
        finishing = undefined;
        if (!stop && hasFinished()) {
          cleaningUp = true;
          agent.stop();
        }
      }, killGraceMs).unref();
    }
  };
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
      finishIfReady();
      if (finishing || cleaningUp) return;
      if (ran >= timeout) interrupt({ exit: "failed", why: `timed out after ${timeout / MINUTE} minutes`, failure: { kind: "timeout" } });
      else if (silent >= stopAfter && errorsSince > 1) interrupt({ exit: "failed", ...because(`nothing but errors for ${stopAfter / MINUTE} minutes`, lastError), failure: { kind: "transient" } });
      else if (silent >= stopAfter) interrupt({ exit: "failed", why: `the agent printed nothing for ${stopAfter / MINUTE} minutes`, failure: { kind: "silence" } });
      if (silent >= warnAfter !== warned) {
        warned = !warned;
        ctx.progress({ silentSince: warned ? lastSignAt.getTime() : null });
      }
      attempt(() => parser.refresh?.());
      report();
    },
    every,
  );
  const attempt = (what: () => void) => {
    try {
      what();
    } catch (err) {
      log(`turn ${turn}: ${(err as Error).message}`);
    }
  };

  const done = agent.ended.then(async (end): Promise<Outcome> => {
    clearInterval(watch);
    clearTimeout(leaving);
    clearTimeout(finishing);
    attempt(() => parser.refresh?.());
    tell(true);
    // The turn counts as ended only once its output is on disk, so whoever reads it next sees all of it.
    await recorder.close();
    return { ...outcome(end, stop, parser, launch.command, lastError || lastLine, cleaningUp, hasFinished()), nativeId: parser.nativeId, usage: parser.usage, contextTokens: parser.contextTokens };
  });
  return { done, interrupt };
}

/** What an ended process means for its turn. */
function outcome(end: ProcessEnd, stop: Stop | null, parser: OutputParser, command: string, said: string, cleanedUp: boolean, completed: boolean): RunOutcome {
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
  if (cleanedUp && !completed) return failed("the turn was no longer complete when cleanup ended");
  if (end.code === 0) return parser.talk ? failed("the agent left in the middle of the conversation") : { exit: "ok" };
  // A CLI or its wrapper can catch a signal and report the shell exit code for it.
  if (cleanedUp && (["SIGTERM", "SIGKILL"] as const).some((signal) => end.signal === signal || end.code === signalExitCode(signal))) return { exit: "ok" };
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

/** A path as it reads from the directory the agent works in; one outside of it as it is. */
function inside(cwd: string, path: string): string {
  const from = isAbsolute(path) ? relative(cwd, path) : "";
  return !from || from.startsWith("..") || isAbsolute(from) ? path : from;
}
