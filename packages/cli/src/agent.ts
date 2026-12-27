import { execFileSync } from "node:child_process";
import { createWriteStream, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { EndTurn, Evidence, NewTask } from "@tjorch/client";
import { belongs, needId, needText, openFile, out, ownTurn, parseTime, readArgs, readOptions, UsageError } from "./context.js";

const KEPT = "recorded here; the server gets it as soon as it can be reached.";

export const TURN_HELP = `Inside a turn. End it with exactly one of these; the first one counts. All but \`done\` also need
--notes "<what is done, what is left>", unless you saved a checkpoint in this turn:
  tjorch turn done "<what is different now>" [--details "<the rest>"] [--children-go-on "<why>"]
                                               the goal is reached; the last one only if child tasks are not finished
  tjorch turn ask "<question>?" --background "<what this is about and why it comes now>"
        [--recommend "<option>: <what happens then>" --option "<other>: <what happens then>" …]
        [--details "<everything else: hashes, paths, commands, risks, what you did so far>"]
                                               for somebody who does not know this task: everything but the details is short and
                                               in words, in the language of the people in this space
        [--until <time after which an answer is useless>]
        [--evidence <file.json>] [--diff <range>]   what to look at before answering: {"reasoning", "checks": [{"name",
                                               "state": "ok|failed|running|unknown", "note"}], "comparison": {"title", "columns",
                                               "rows"}, "files", "attachments"}, and the changes of a git range such as main...HEAD
        [--premise <check> --arg key=value …]  what must still be true when the answer takes effect
                                               a person decides; without options the answer is free text
  tjorch turn wait "<reason>" --check <name> [--arg key=value …] --until <time>
                                               the server checks the condition and wakes you with the evidence
  tjorch turn wait "<reason>" --until <time> | --for-task <id> [--until <time>] | --for-children [--until <time>]
  tjorch turn stuck "<reason>"              you cannot continue, and nothing you could ask for would help;
                                               if a decision, a permission or a step by a person would, ask for that
  tjorch turn fresh "<notes>"                   a new start with an empty context; the notes are all that is kept

While you work:
  tjorch turn checkpoint "<state and next steps>"   saves your notes; does not end the turn
  tjorch task new "<goal>" [--title <text>] [--agent <name>] [--model <name>] [--urgent] [--dock <id> …] [--read-only | --writes <dir> … [--worktree | --in-place]]
                                                    creates a child task; it writes where you do and has your docks unless you say otherwise

  tjorch turn tell <task id> "<text>"               a message to another task of the same tree or space: read in its next
                                                    turn, or at once if it waits for this very task

  tjorch turn attach <file>                         keeps a file with the task, for the person or as evidence
  tjorch turn fetch <id> [<path>]                   writes a file somebody gave you to <path>, or outside of every checkout,
                                                    and prints where
  tjorch turn link <kind> <id> [--url <url>] [--title <text>] [--state <text>]
                                                    says what the task is about, e.g. pull_request acme/web#12

Times are ISO 8601 (2026-01-31T09:00:00Z) or from now (+30m, +2h, +1d).
`;

export async function turnCommand(command: string, args: string[]): Promise<number> {
  if (command === "help" || command === "--help") return out(TURN_HELP), 0;
  const { values, positionals } = readOptions(
    "turn",
    command,
    args,
    {
      option: { type: "string", multiple: true },
      recommend: { type: "string" },
      background: { type: "string" },
      details: { type: "string" },
      until: { type: "string" },
      "for-task": { type: "string" },
      "for-children": { type: "boolean" },
      check: { type: "string" },
      premise: { type: "string" },
      evidence: { type: "string" },
      diff: { type: "string" },
      url: { type: "string" },
      title: { type: "string" },
      state: { type: "string" },
      notes: { type: "string" },
      "children-go-on": { type: "string" },
      arg: { type: "string", multiple: true },
    },
    {
      done: [1, "details", "children-go-on", "notes"],
      ask: [1, "background", "recommend", "option", "details", "until", "evidence", "diff", "premise", "arg", "notes"],
      wait: [1, "until", "for-task", "for-children", "check", "arg", "notes"],
      stuck: [1, "notes"],
      fresh: [1],
      checkpoint: [1],
      tell: [2],
      attach: [1],
      fetch: [2],
      link: [2, "url", "title", "state"],
    },
  );
  belongs(values, "arg", command === "ask" ? "premise" : "check");
  const turn = ownTurn();
  // An agent in a session a person has taken over knows these commands from its brief, and would look for another way.
  if (!turn && process.env.TJORCH_TASK) throw new UsageError("there is no turn to end: a person works with you in this session, and hands it back when they are done");
  if (!turn) throw new UsageError("`tjorch turn …` only works inside a turn started by tjorch");
  if (command === "attach") {
    const { attachment } = await turn.attach(await openFile(needText(positionals[0], "a file")));
    out(`attached as ${attachment.id}: ${attachment.name}`);
    return 0;
  }
  if (command === "fetch") {
    const { name, data } = await turn.fetch(needId(positionals[0], "the number of a file"));
    const path = positionals[1] ?? join(mkdtempSync(join(tmpdir(), "tjorch-file-")), name); // in a worktree it would be work that is nowhere else
    await pipeline(data, createWriteStream(path, { flags: "wx" })); // never over something that is there
    out(path);
    return 0;
  }
  if (command === "link") {
    const { reference } = await turn.link({ kind: needText(positionals[0], "a kind, such as pull_request"), id: needText(positionals[1], "an id, such as acme/web#12"), url: values.url, title: values.title, state: values.state });
    out(`this task is about ${reference.kind} ${reference.id}`);
    return 0;
  }
  if (command === "tell") {
    const { effect } = await turn.tell(needId(positionals[0]), needText(positionals[1], "a message"));
    out(effect);
    return 0;
  }
  const text = needText(positionals[0], "a text argument");
  if (command === "checkpoint") {
    const { kept } = await turn.checkpoint(text);
    out(`${kept ? KEPT : "checkpoint saved."} The turn goes on.`);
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
          title: text,
          background: needText(values.background, '--background "<what this is about and why it comes now>"'),
          options: [...(values.recommend ? [{ ...readOption(values.recommend), recommended: true }] : []), ...(values.option ?? []).map(readOption)],
          details: values.details,
          evidence: values.evidence || values.diff ? readEvidence(values.evidence, values.diff) : undefined,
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
      ending = { kind: "done", result: values.details ? `${text}\n\n${values.details}` : text, childrenGoOn: values["children-go-on"] };
      break;
    default:
      process.stderr.write(`tjorch: unknown command "turn ${command}"\n${TURN_HELP}`);
      return 2;
  }
  const { kept } = await turn.end({ ...(values.notes ? { notes: values.notes } : {}), ...ending });
  out(`${kept ? KEPT : `recorded: ${command}.`} End your turn now.`);
  return 0;
}

function readOption(option: string): { label: string; effect: string } {
  const [, label, effect] = /^(.+?):\s+(.+)$/s.exec(option.trim()) ?? [];
  if (!label || !effect) throw new UsageError(`say what happens when "${option}" is chosen: "<option>: <what happens then>"`);
  return { label, effect };
}

/** The evidence of a question: what the file says, with the changes of a git range of the current repository. */
function readEvidence(file: string | undefined, range: string | undefined): Partial<Evidence> {
  const evidence = file ? (JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8")) as Partial<Evidence>) : {};
  if (!range) return evidence;
  // Unquoted names, and a renamed file as one removed and one added, so that both outputs name every file the same way.
  const git = (...options: string[]) => execFileSync("git", ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", ...options, "--end-of-options", range], { encoding: "utf8", maxBuffer: 64_000_000 });
  const diffs = git().split(/^(?=diff --git )/m).filter(Boolean);
  const files = git("--numstat").split("\n").filter(Boolean).map((line, i) => {
    const [added, removed, path] = line.split("\t") as [string, string, string];
    const hunks = diffs[i]!.search(/^@@/m); // none in a binary file
    const diff = hunks < 0 ? null : diffs[i]!.slice(hunks);
    // A single huge file must not keep the question from being asked; its numbers say enough.
    return { path, added: Number(added) || 0, removed: Number(removed) || 0, diff: diff && diff.length <= 60_000 ? diff : null };
  });
  return { ...evidence, files: [...(evidence.files ?? []), ...files] };
}

/** `tjorch task new` inside a turn creates a child of the turn's task. */
export async function childTask(goal: string | undefined, input: Pick<Partial<NewTask>, "agent" | "model" | "title" | "urgent" | "space" | "docks" | "writes">): Promise<number> {
  const { task } = await ownTurn()!.createTask({ goal: needText(goal, "a goal"), ...input });
  out(`task ${task.id} created as a child of task ${task.parentId}: ${task.title}`);
  return 0;
}
