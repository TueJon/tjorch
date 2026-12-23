import { parseArgs } from "node:util";
import type { Action, EndTurn, NewTask, RiskLevel } from "@tjorch/client";
import { client, inTurn, needId, needText, out, parseTime, readArgs, UsageError } from "./context.js";

export const TURN_HELP = `Inside a turn. End it with exactly one of these; the first one counts. All but \`done\` also need
--notes "<what is done, what is left>", unless you saved a checkpoint in this turn:
  tjorch turn done "<result>"                  the goal is reached
  tjorch turn ask "<question>" [--recommend "<option>" --option "<other>" …]
        [--done "<what you did>"] [--effect "<what the answer starts>"]
        [--risk low|medium|high --risk-text "<what could go wrong>"]
        [--action <class> --target <what> … [--fact key=value …]]
                                               what the recommended option does, so that a standing rule can allow it
        [--rule "<standing rule you propose>"] [--group <key>] [--until <time after which an answer is useless>]
        [--premise <check> --arg key=value …]  what must still be true when the answer takes effect
                                               a person decides; without options the answer is free text
  tjorch turn wait "<reason>" --check <name> [--arg key=value …] --until <time>
                                               the server checks the condition and wakes you with the evidence
  tjorch turn wait "<reason>" --until <time> | --for-task <id> [--until <time>] | --for-children [--until <time>]
  tjorch turn stuck "<reason>"              you cannot continue; a person takes the next move
  tjorch turn fresh "<notes>"                   a new start with an empty context; the notes are all that is kept

While you work:
  tjorch turn checkpoint "<state and next steps>"   saves your notes; does not end the turn
  tjorch task new "<goal>" [--title <text>] [--agent <name>] [--model <name>] [--urgent] [--read-only | --writes <dir> … [--worktree]]
                                                    creates a child task; it writes where you do unless you say otherwise

Times are ISO 8601 (2026-01-31T09:00:00Z) or from now (+30m, +2h, +1d).
`;

export async function turnCommand(command: string, args: string[]): Promise<number> {
  if (command === "help" || command === "--help") return out(TURN_HELP), 0;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      option: { type: "string", multiple: true },
      recommend: { type: "string" },
      done: { type: "string" },
      effect: { type: "string" },
      risk: { type: "string" },
      "risk-text": { type: "string" },
      rule: { type: "string" },
      group: { type: "string" },
      until: { type: "string" },
      "for-task": { type: "string" },
      "for-children": { type: "boolean" },
      check: { type: "string" },
      premise: { type: "string" },
      action: { type: "string" },
      target: { type: "string", multiple: true },
      fact: { type: "string", multiple: true },
      notes: { type: "string" },
      arg: { type: "string", multiple: true },
    },
  });
  const scope = inTurn();
  if (!scope) throw new UsageError("`tjorch turn …` only works inside a turn started by tjorch");
  const turn = client().turn(scope);
  const text = needText(positionals[0], "a text argument");
  if (command === "checkpoint") {
    await turn.checkpoint(text);
    out("checkpoint saved. The turn goes on.");
    return 0;
  }
  let ending: EndTurn;
  switch (command) {
    case "fresh":
      ending = { kind: "fresh", notes: text };
      break;
    case "ask":
      ending = {
        kind: "ask",
        decision: {
          question: text,
          options: [...(values.recommend ? [{ label: values.recommend, recommended: true }] : []), ...(values.option ?? []).map((label) => ({ label }))],
          done: values.done,
          effect: values.effect,
          risk: values.risk ? { level: values.risk as RiskLevel, text: values["risk-text"] ?? "" } : undefined,
          action: values.action ? { class: values.action, targets: values.target ?? [], facts: readArgs(values.fact) as Action["facts"] } : undefined,
          rule: values.rule,
          group: values.group,
          premise: values.premise ? { name: values.premise, args: readArgs(values.arg) } : undefined,
          until: values.until ? parseTime(values.until) : undefined,
        },
      };
      break;
    case "wait":
      ending = {
        kind: "wait",
        reason: text,
        until: values.until ? parseTime(values.until) : undefined,
        forTask: values["for-task"] ? needId(values["for-task"]) : undefined,
        forChildren: values["for-children"] || undefined,
        check: values.check ? { name: values.check, args: readArgs(values.arg) } : undefined,
      };
      break;
    case "stuck":
      ending = { kind: "stuck", reason: text };
      break;
    case "done":
      ending = { kind: "done", result: text };
      break;
    default:
      process.stderr.write(`tjorch: unknown command "turn ${command}"\n${TURN_HELP}`);
      return 2;
  }
  await turn.end({ ...(values.notes ? { notes: values.notes } : {}), ...ending });
  out(`recorded: ${command}. End your turn now.`);
  return 0;
}

/** `tjorch task new` inside a turn creates a child of the turn's task. */
export async function childTask(goal: string | undefined, input: Pick<Partial<NewTask>, "agent" | "model" | "title" | "urgent" | "context" | "writes">): Promise<number> {
  const { task } = await client().turn(inTurn()!).createTask({ goal: needText(goal, "a goal"), ...input });
  out(`task ${task.id} created as a child of task ${task.parentId}: ${task.title}`);
  return 0;
}
