import { TjorchError } from "@tjorch/client";
import type { SetupProblem } from "@tjorch/runner";
import { out, UsageError } from "./context.js";

/** Where the agents work: on the machine of the server, or on others, one of which this may be. */
export type Layout = "single" | "server" | "runner";

/** What a command has done that sets something up or looks at it, and what is left to do. `--json` prints it as it stands. */
export interface Report {
  /** Whether it is now as it was asked to be; of a look, whether nothing is wrong. */
  ok: boolean;
  /** Null as long as nobody has decided that. */
  layout: Layout | null;
  /** What has been changed. What was so before is not in it. */
  done: string[];
  /** Decisions nobody has taken: the option that says it, the values it can have, and what is to be decided. */
  missing: Array<{ flag: string; values: string[]; question: string }>;
  problems: Problem[];
  /** Good to know, and nothing to do. */
  notes: string[];
  /** What comes next: where, what is typed there, until when that is good, and what for. */
  next: Array<{ on: string; run: string; until?: string; why?: string; needsPerson?: boolean }>;
}

export interface Problem {
  about: string;
  text: string;
  /** What is typed against it. */
  fix?: string;
  /** Only a person can do that: log in to a provider, or set a password. */
  needsPerson?: boolean;
  /** Nothing starts as long as it is so. */
  stops?: boolean;
}

export const HERE = "this machine";
export const AGENTS_MACHINE = "the machine with the agents";

export const reportOn = (layout: Layout | null): Report => ({ ok: false, layout, done: [], missing: [], problems: [], notes: [], next: [] });

export const problemOf = ({ about, problem, fix, needsPerson, stops }: SetupProblem): Problem => ({ about, text: problem, fix, needsPerson, stops: stops || undefined });

export const saying = ({ about, text, fix, needsPerson }: Problem): string => `${about}: ${text}${fix ? `; ${needsPerson ? "a person does that with" : "what helps"}: ${fix}` : ""}`;

/** Does something and prints the report on it. What was in the way is part of that; a mistake of tjorch is not, and keeps its stack. */
export async function reporting(report: Report, json: boolean | undefined, work: (report: Report) => Promise<void>): Promise<number> {
  try {
    await work(report);
  } catch (err) {
    if (!(err instanceof Error) || !(err instanceof TjorchError || err instanceof UsageError || err.constructor === Error)) throw err;
    report.problems.push({ about: err instanceof TjorchError ? "the server" : HERE, text: err.message });
  }
  return print(report, json);
}

/** Says it, and gives the exit code: 0 it is so, 1 something is in the way, 2 a decision is missing. */
export function print(report: Report, json = false): number {
  if (json) out(JSON.stringify(report, null, 2));
  else {
    for (const text of report.done) out(text);
    for (const text of report.notes) out(text);
    for (const problem of report.problems) out(saying(problem));
    for (const { flag, values, question } of report.missing) out(`${question}\n${values.length ? `${flag} ${values.join("|")} says it` : `${flag} says yes`}; without a terminal nobody is asked`);
    for (const { on, run, until, why } of report.next) out(`next, on ${on}: ${run}${why ? `\n  ${why}` : ""}${until ? `\n  good until ${until}` : ""}`);
  }
  return report.ok ? 0 : report.missing.length ? 2 : 1;
}
