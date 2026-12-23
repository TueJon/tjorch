import { CommandError, type TextLimits } from "./types.js";

/**
 * What people read about a task: the title, a question and the first line of a result. The reader
 * changes between many topics and does not know this one, so these texts are short and in words; what
 * only somebody who knows the task can use belongs into the details. All limits are here, in characters.
 */
export const TEXT_LIMITS: TextLimits = {
  questionTitle: 90,
  background: 280,
  effect: 120,
  taskTitle: 90,
  resultLine: 140,
  instructions: 8000,
};

/** Programs whose names are no words of a sentence. Written with a capital, `Git` is a name like any other. */
const COMMANDS = "git|npm|pnpm|npx|yarn|pip|cargo|docker|kubectl|systemctl|journalctl|sudo|ssh|scp|rsync|curl|wget|grep|sed|awk|chmod|chown|psql|sqlite3|tsc|vitest|pytest|tjorch";

const UNREADABLE: Array<[what: string, pattern: RegExp]> = [
  ["code", /`[^`]*`?/],
  ["a link", /\b[a-z]+:\/\/\S+/i],
  ["a path", /(?<![^\s("'„“])(?:~|\.{1,2})?\/[\w.@~-]+\S*|\b[a-z]:\\\S+/i],
  ["a path", /(?<!\S)(?!\d+\/\d+\/\d+\b)[\w.@~-]+(?:\/[\w.@~-]+){2,}/],
  ["a path", /(?<!\S)[\w.@~-]+\/[\w@~-]*\.[a-z]\w{0,4}\b/],
  ["a long id", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ["a hash", /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/],
  ["a long id", /\b(?=\w*\d)(?=\w*[a-z])\w{16,}\b|\b\d{12,}\b/i],
  ["a command", /(?<!\S)--?[a-z][\w-]*(?:=\S+)?/],
  ["a command", new RegExp(`(?<![\\w-])(?:${COMMANDS})(?![\\w-])(?: [\\w-]+)?`)],
];

const length = (text: string): number => [...text].length;

/** A text cut to a limit, for titles nobody wrote as one. */
export function cut(text: string, limit: number): string {
  const line = text.trim().split("\n")[0]!.trim();
  return length(line) <= limit ? line : `${[...line].slice(0, limit - 1).join("").trimEnd()}…`;
}

/** Checks a text for people. `what` names it in the refusal, which says what is wrong and where the rest belongs. `words: false` leaves people the choice of their own words. */
export function checkText(what: string, text: string, limit: number, { words = true, rest = "details" }: { words?: boolean; rest?: "details" | "goal" } = {}): string {
  const checked = text.trim();
  const over = length(checked) - limit;
  if (over > 0) throw new CommandError("invalid_input", `${what} has ${length(checked)} characters, ${over} too many: at most ${limit}. Say it shorter and put the rest into the ${rest}`);
  if (!words) return checked;
  for (const [kind, pattern] of UNREADABLE) {
    const found = pattern.exec(checked);
    if (found) throw new CommandError("invalid_input", `${what} contains ${kind} ("${cut(found[0].trim().replace(/[?!.,;:)]+$/, ""), 60)}"), which says nothing to a person who does not know this task. Name the thing in words and put this into the ${rest}`);
  }
  return checked;
}

/** The result of a task: its first line says what is different now, everything below is the details. */
export function checkResult(result: string, limits: TextLimits): string {
  const [first, ...rest] = result.trim().split("\n");
  return [checkText("the first line of the result", first!, limits.resultLine), ...rest].join("\n");
}
