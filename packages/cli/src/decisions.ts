import type { AnswerInput, DecisionQuery } from "@tjorch/client";
import { sayIfAway } from "./away.js";
import { AGENT_ONLY, belongs, CHILDREN_OPTIONS, client, endWithChildren, inTurn, needId, out, parseTime, readArgs, readOptions, UsageError } from "./context.js";
import { printDecision } from "./print.js";

/** `<id>@<revision>`, as `decision list` shows it, and what follows after `=`. */
function readRef(text: string, example: string): { decision: number; revision: number; rest: string } {
  const match = /^(\d+)@(\d+)(?:=([\s\S]+))?$/.exec(text);
  if (!match) throw new UsageError(`cannot read "${text}"; write ${example}, with the revision that \`tjorch decision list\` showed`);
  return { decision: Number(match[1]), revision: Number(match[2]), rest: match[3] ?? "" };
}

const RESULTS = { answered: "answered", already_answered: "was already answered; nothing changed" };

/**
 * Sends answers. The revision is the one `decision list` showed: if the question has changed since,
 * the answer is not applied.
 */
async function send(answers: AnswerInput[]): Promise<number> {
  const api = client();
  const { results } = await api.answer(answers);
  for (const { decision, result, current } of results) {
    const changed = current.closedAt === null ? `has changed (it is at revision ${current.revision} now); look again with \`tjorch decision list\`` : "is no longer open";
    out(`decision ${decision}: ${result === "changed" ? changed : RESULTS[result]}`);
  }
  const held = results.filter((r) => r.result === "answered" && r.current.state === "held");
  if (held.length) out(`takes effect at ${held[0]!.current.answer!.effectiveAt}; until then: tjorch decision take-back ${held.map((r) => `${r.decision}@${r.current.revision}`).join(" ")}`);
  const answered = new Set(results.filter((r) => r.result === "answered").map((r) => r.current.taskId));
  await sayIfAway(api, await Promise.all([...answered].map(async (id) => (await api.task(id)).task)));
  return results.every((r) => r.result === "answered") ? 0 : 1;
}

export async function decisionCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError(`${AGENT_ONLY}; decisions are answered by a person`);
  const { values, positionals } = readOptions("decision", command, args, { until: { type: "string" }, "for-task": { type: "string" }, check: { type: "string" }, arg: { type: "string", multiple: true }, reason: { type: "string" }, state: { type: "string" }, all: { type: "boolean" }, ...CHILDREN_OPTIONS }, {
    list: [0, "state", "all"],
    show: [1],
    answer: [Infinity],
    reject: [2, "with-children", "keep-children"],
    "take-back": [Infinity],
    later: [Infinity, "until", "for-task", "check", "arg", "reason"],
    now: [Infinity],
  });
  belongs(values, "arg", "check");
  const api = client();
  const ids = () => (positionals.length ? positionals.map((p) => needId(p, "a decision id")) : [needId(undefined, "one or more decision ids")]);
  switch (command) {
    case "list": {
      const { items, next } = await api.decisions({ state: values.state as DecisionQuery["state"], person: values.all ? "*" : undefined });
      if (!items.length) out(`no ${values.state ?? "open"} decisions`);
      items.forEach((d, i) => (i && out(""), printDecision(d, d.task)));
      if (next) out("… and more");
      return 0;
    }
    case "show": {
      const { decision, task } = await api.decision(needId(positionals[0], "a decision id"));
      printDecision(decision, task, true);
      return 0;
    }
    case "answer": {
      if (!positionals.length) throw new UsageError("expected one or more <decision id>@<revision>=<option or text>");
      return send(
        await Promise.all(positionals.map(async (pair) => {
          const { decision, revision, rest } = readRef(pair, "<decision id>@<revision>=<option or text>");
          if (!rest) throw new UsageError(`"${pair}" has no answer; write <decision id>@<revision>=<option or text>`);
          // An answer that names an option chooses it; anything else is free text.
          const option = (await api.decision(decision)).decision.options.find((o) => o.id === rest || o.label.toLowerCase() === rest.toLowerCase());
          return { decision, revision, ...(option ? { option: option.id } : { text: rest }) };
        })),
      );
    }
    case "reject": {
      const { decision, revision } = readRef(positionals[0] ?? "", "<decision id>@<revision>");
      return endWithChildren(values, (children) => send([{ decision, revision, reject: true, text: positionals[1], children }]));
    }
    case "take-back": {
      if (!positionals.length) throw new UsageError("expected one or more <decision id>@<revision>");
      const { results } = await api.takeBack(positionals.map((p) => readRef(p, "<decision id>@<revision>")));
      for (const r of results) out(`decision ${r.decision}: ${{ taken_back: "answer taken back; the question is open again", not_answered: "has no answer", too_late: "too late, the answer has taken effect", changed: "has another answer by now, which stays" }[r.result]}`);
      return results.every((r) => r.result === "taken_back") ? 0 : 1;
    }
    case "later": {
      const { decisions } = await api.snooze(ids(), {
        until: values.until && parseTime(values.until),
        forTask: values["for-task"] ? needId(values["for-task"]) : undefined,
        check: values.check ? { name: values.check, args: readArgs(values.arg) } : undefined,
        reason: values.reason,
      });
      for (const d of decisions) out(`decision ${d.id}: put off ${d.snooze!.reason}`);
      return 0;
    }
    case "now":
      await api.unsnooze(ids());
      out("back in the list");
      return 0;
    default:
      process.stderr.write(`tjorch: unknown command "decision ${command}"\n`);
      return 2;
  }
}
