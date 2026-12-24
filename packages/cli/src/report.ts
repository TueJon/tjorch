import { out } from "./context.js";

/** What a command that sets something up has done, and what is left to do. `--json` prints it as it stands. */
export interface Report {
  /** Whether it is now as it was asked to be. */
  ok: boolean;
  layout: "runner";
  /** What has been changed. What was so before is not in it. */
  done: string[];
  /** Decisions nobody has taken: the option that says it, the values it can have, and what is to be decided. */
  missing: Array<{ flag: string; values: string[]; question: string }>;
  problems: Array<{ about: string; text: string }>;
  next: Array<{ on: string; run: string }>;
}

/** Says it, and gives the exit code: 0 it is so, 1 something is in the way, 2 a decision is missing. */
export function print(report: Report, json = false): number {
  if (json) out(JSON.stringify(report, null, 2));
  else {
    for (const text of report.done) out(text);
    for (const { about, text } of report.problems) out(`${about}: ${text}`);
    for (const { flag, question } of report.missing) out(`${question}\n${flag} says yes; without a terminal nobody is asked`);
    for (const { on, run } of report.next) out(`next, on ${on}: ${run}`);
  }
  return report.ok ? 0 : report.missing.length ? 2 : 1;
}
