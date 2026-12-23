import type { CheckRef, Wait } from "./types.js";

/** JSON with sorted keys, so equal arguments always give the same text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Two check waits with the same key hang on the same condition and are polled once. */
export const checkKey = (check: CheckRef): string => `check:${check.name}:${canonical(check.args)}`;

/** What a wait hangs on, as a key shared by every task hanging on the same thing. */
export function waitKey(wait: Omit<Wait, "sentence">): string {
  switch (wait.kind) {
    case "check":
      return checkKey(wait.check!);
    case "task":
      return `task:${wait.forTask}`;
    case "time":
      return `time:${wait.until}`;
    case "decision":
      return `decision:${wait.decisionId}`;
    default:
      return `${wait.kind}:${wait.id}`;
  }
}

export const describeCheck = (check: CheckRef): string => {
  const args = Object.entries(check.args).map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
  return `${check.name}${args.length ? ` (${args.join(", ")})` : ""}`;
};

/** One sentence that says what a task hangs on. "Since when" is the wait's `createdAt`. */
export function describeWait(wait: Omit<Wait, "sentence">): string {
  switch (wait.kind) {
    case "decision":
      return `a person's answer to: ${wait.reason}`;
    case "time":
      return `the time ${wait.until}`;
    case "task":
      return `task ${wait.forTask} to be done, at the latest until ${wait.until}`;
    case "children":
      return `its child tasks to be done, at the latest until ${wait.until}`;
    case "check": {
      const seen = wait.evidence ? ` (checked ${wait.evidence.polls} times, last ${wait.evidence.at}${wait.evidence.error ? `: ${wait.evidence.error}` : ""})` : " (not checked yet)";
      return `the check ${describeCheck(wait.check!)}, at the latest until ${wait.until}${seen}`;
    }
    case "person":
      return `a person: ${wait.reason}`;
    case "takeover":
      return `${wait.reason}, until the session is handed back`;
  }
}
