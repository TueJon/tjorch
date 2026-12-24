import { normalizeQuestion } from "./decisions.js";
import { blank } from "./store.js";
import { checkResult } from "./texts.js";
import { CommandError, type Ending, type TextLimits } from "./types.js";

/** A time somebody named. */
export function isoTime(text: string): string {
  const time = Date.parse(text);
  if (Number.isNaN(time)) throw new CommandError("invalid_input", `"${text}" is not an ISO time`);
  return new Date(time).toISOString();
}

export const alreadyEnded = (ending: Ending): string => `this turn already ended with "${ending.kind}"; it cannot be changed`;

/** The time an ending names: until when to wait, or to when a question has to be answered. */
export const deadlineOf = (ending: Ending): string | undefined => (ending.kind === "wait" ? ending.until : ending.kind === "ask" ? ending.decision.until : undefined);

/**
 * Checks how an agent wants to end its turn, as far as that takes no other task and no clock, and gives it its stored
 * shape. The runner does so before it passes the ending on or keeps it, the server before it stores it.
 */
export function checkEnding(d: Ending, taskId: number, texts: TextLimits): Ending {
  const need = (text: string | undefined, what: string) => {
    if (blank(text)) throw new CommandError("invalid_input", `${what} must not be empty`);
  };
  switch (d?.kind) {
    case "fresh":
      return { kind: "fresh" };
    case "done":
      need(d.result, "result");
      return { kind: "done", result: checkResult(d.result, texts), ...(blank(d.childrenGoOn) ? {} : { childrenGoOn: d.childrenGoOn.trim() }) };
    case "stuck":
      need(d.reason, "reason");
      return { kind: "stuck", reason: d.reason };
    case "ask": {
      const decision = normalizeQuestion(d.decision ?? {}, texts);
      return { kind: "ask", decision: { ...decision, ...(decision.until ? { until: isoTime(decision.until) } : {}) } };
    }
    case "wait": {
      need(d.reason, "reason");
      const { forTask, forChildren, check, until } = d;
      const targets = [forTask !== undefined, forChildren === true, check !== undefined].filter(Boolean).length;
      if (targets > 1 || (targets === 0 && until === undefined)) throw new CommandError("invalid_input", "wait needs exactly one of: until, forTask, forChildren, check");
      if (forTask === taskId) throw new CommandError("invalid_input", "a task cannot wait for itself");
      // A deadline nobody named is set when the wait begins.
      return {
        kind: "wait",
        reason: d.reason,
        ...(until === undefined ? {} : { until: isoTime(until) }),
        ...(forTask === undefined ? {} : { forTask }),
        ...(forChildren ? { forChildren: true } : {}),
        ...(check === undefined ? {} : { check: { name: check.name, args: check.args ?? {} } }),
      };
    }
    default:
      throw new CommandError("invalid_input", "unknown ending");
  }
}
