import { describeActor } from "./actors.js";
import type { BriefData } from "./briefs.js";
import type { Checkout, LeftBehind, TextLimits, Turn } from "./types.js";

/**
 * The core instructions: everything an agent has to know to work on a task. Kept below 2 KB; the
 * details of each command come from `tjorch turn --help` and from the refusals of the server.
 */
export const protocol = (limits: TextLimits): string => `## How to end this turn
Finish with exactly one \`tjorch turn\` command, then stop. The first one counts.
- \`tjorch turn done "<what is different now>" [--details "<the rest>"]\`: the goal is reached.
- \`tjorch turn ask "<question>?" --background "<what this is about, why now>" --recommend "<option>: <what happens then>" --option "<other>: <what happens then>" [--details "<the rest>"]\`: a person must decide. Without options the answer is free text.
- \`tjorch turn wait "<reason>" --check <name> [--arg key=value] --until <time>\`: the server checks and wakes you with the evidence. Also \`--until\` alone, \`--for-task <id>\`, \`--for-children\`. Never poll by ending turns.
- \`tjorch turn stuck "<reason>"\`: nothing a person could answer or do would help. Otherwise \`ask\` for exactly that.
- \`tjorch turn fresh "<notes>"\`: you need an empty context.

Your reader knows nothing about this task and has many others. Write questions, background, what happens, titles and the first line of a result in plain words: hashes, paths, ids and commands go into the details. Longest: question ${limits.questionTitle} characters, background ${limits.background}, what happens ${limits.effect}, result line ${limits.resultLine}, title ${limits.taskTitle}.

Whoever continues may start without your memory: \`ask\`, \`wait\` and \`stuck\` need \`--notes "<what is done, what is left>"\`, or \`tjorch turn checkpoint "<notes>"\` before, which does not end the turn. Save one before long steps.

\`tjorch task new "<goal>" --title "<what it is about>"\` creates a child task. Being blocked by a task or a check is a wait, not a question. End any background process you started before you end your turn. The runner stops processes left behind. Work that must continue belongs in a service. Wait for it with a check. Times: ISO 8601 or \`+30m\`.`;

const RESUMED = "## How to end this turn\nAs before: exactly one `tjorch turn` command (`tjorch turn --help` lists them), then stop.";

/**
 * The brief of a turn. A fresh agent gets the goal, the saved notes and the instructions. A resumed
 * one already has them in its context and gets only what is new: why it runs and what changed.
 * `checkouts` says where the task writes. It names no file of the server: the agent may be on another machine.
 */
export function renderBrief(data: BriefData, checkouts?: Checkout[]): string {
  const { task, turn, previous } = data;
  const file = (f: BriefData["files"][number]) => `${f.name}; get it with: tjorch turn fetch ${f.id}`;
  const fresh = turn.mode === "fresh";
  const parts: string[] = [`# Task ${task.id}: ${task.title}`, `Turn ${turn.seq}. It is ${data.now}.`];
  if (fresh) {
    parts.push("", "## Goal", task.goal);
    const added = data.files.filter((f) => !data.messages.some((m) => m.id === f.messageId));
    if (added.length) parts.push("", "## Files added to this task", ...added.map((f) => `- ${file(f)}`));
    if (checkouts) parts.push("", "## Where you write", ...places(checkouts));
    parts.push(...docks(data));
    if (data.instructions.length) parts.push("", "## Instructions", data.instructions.join("\n\n"));
    if (data.scope) parts.push("", "## What you may do without asking", data.scope, "Ask before anything beyond that.");
  }

  const why = reasons(data);
  // The likeliest cause besides forgetting it: a login shell that sets its own PATH.
  if (turn.reminder) why.push('If your shell does not find `tjorch`, run "$TJORCH_COMMAND" instead.');
  if (why.length) parts.push("", "## Why you are running", ...why);
  if (data.messages.length) parts.push("", "## New messages", ...data.messages.map((m) => [`- ${describeActor(m.from)}, ${m.createdAt}: ${m.text}`, ...data.files.filter((f) => f.messageId === m.id).map((f) => `  with the file ${file(f)}`)].join("\n")));

  parts.push("", "## State");
  if (!fresh) parts.push("You continue your own session; your notes are as you left them.");
  else if (task.notes) parts.push(previous ? "You start with an empty context. Notes saved by the turn before:" : "Notes:", task.notes);
  else parts.push(previous ? "You start with an empty context and no notes were saved. Look at what is there before you continue." : "Nothing has been done yet.");

  parts.push("", fresh ? protocol(data.texts) : RESUMED);
  if (data.space.language !== null) parts.push("", `Whatever people read, write it in ${languageName(data.space.language)}.`);
  return parts.join("\n");
}

const languageName = (tag: string): string => new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? tag;

/** The docks besides the one the agent starts in. Some CLIs show them to it, others know nothing of them; so it is said here. */
function docks({ task, docks, space }: BriefData): string[] {
  const more = space.docks.map((d) => d.id).filter((id) => id !== task.dock && !task.docks.includes(id));
  if (!docks.length && !more.length) return [];
  return ["", "## Docks", `You start in the dock ${task.dock}.`, ...docks.map((d) => `- You also have ${d.id}: ${d.directory}. Read the AGENTS.md there before you use it.`), ...(more.length ? [`- A child task can have ${more.join(", ")}: \`tjorch task new "<goal>" --dock <id>\`.`] : [])];
}

function places(checkouts: Checkout[]): string[] {
  if (!checkouts.length) return ["No checkout is reserved for you, and other tasks may be changing what you see. That forbids nothing your goal asks for: change a repository in a git worktree of your own."];
  return checkouts.map((c) => c.path === null ? `- your own worktree of ${c.checkout}, which is made when your turn starts` : `- ${c.path}${c.branch ? `, your own worktree of ${c.checkout} on the branch ${c.branch}${c.outdated ? `. What is new at origin could not be fetched (${c.outdated}), so it may start from an old state: try \`git fetch\`, and say in your result if you built on it` : ""}` : ", reserved for you until this task is finished"}`);
}

/** What a checkout on a machine a task has gone away from still holds, in words. */
export function leftBehind({ directory, branch, uncommitted, unpushed }: LeftBehind): string {
  const where = `${directory}${branch === null ? "" : `, on branch ${branch}`}`;
  if (uncommitted === null && unpushed === null) return `${where}: nobody could look what of it is nowhere else`;
  const files = uncommitted === null ? "nobody could look for changes that are not committed" : uncommitted === 0 ? null : `${uncommitted} changed ${uncommitted === 1 ? "file" : "files"} not committed`;
  const commits = unpushed === null ? "nobody could look for commits that are not pushed" : unpushed === 0 ? null : `${unpushed} ${unpushed === 1 ? "commit" : "commits"} not pushed`;
  return `${where}: ${[files, commits].filter(Boolean).join(", ") || "everything is pushed"}`;
}

function reasons(data: BriefData): string[] {
  const { turn, previous } = data;
  const lines: string[] = [];
  if (previous && previous.exit !== "ok") {
    const how = previous.exit === "failed" ? "failed" : `was ${previous.exit}`;
    lines.push(`Your previous turn ${how}${previous.diagnostic ? `: ${previous.diagnostic}` : ""}. Check what it left behind before you continue.`);
    if (previous.ending) lines.push(`The previous turn chose "${previous.ending.kind}". The turn had to finish successfully for that choice to take effect. Choose again when you are done.`);
  }
  if (data.replaced) lines.push("The machine you worked on has been replaced since, or was brought back from an older copy. What had not been pushed or saved elsewhere may be gone, and its processes are. Look at what is there before you continue.");
  for (const { machine, left } of data.moved) {
    lines.push(`This task has gone to another machine: you worked on "${machine}" before, and your files, processes and context of there are not here. What was pushed can be fetched; the rest has to be done again, unless somebody brings it.${left.length ? " What you left there:" : ""}`);
    lines.push(...left.map((checkout) => `- ${leftBehind(checkout)}`));
  }
  if (turn.reminder) lines.push(`${data.refused ? `Your previous turn chose "${data.refused.ending}" while the server could not be reached. It was refused afterwards: ${data.refused.why}.` : "Your previous turn ended without a next action."} Do not redo the work. Choose the next action now.`);
  const chosen = data.superseded ? previous?.ending : null;
  if (chosen && chosen.kind !== "fresh") {
    const what = { done: () => `reported done ("${(chosen as { result: string }).result.split("\n")[0]}")`, stuck: () => `handed back ("${(chosen as { reason: string }).reason}")`, wait: () => `chose to wait ("${(chosen as { reason: string }).reason}")`, ask: () => `asked "${(chosen as { decision: { title: string } }).decision.title}"` }[chosen.kind]();
    lines.push(`You ${what}, but a message arrived that you had not seen, so that did not take effect. Deal with it, then end the turn again. If there is none below, it was taken back.`);
  }
  for (const wait of data.waits) lines.push(...wakeReason(wait, data.awaited));
  return lines;
}

function wakeReason(wait: BriefData["waits"][number], awaited: BriefData["awaited"]): string[] {
  const tasks = () => awaited.map(({ id, state, here }) => (here ? `- Task ${id} "${here.title}" is ${state}${here.result ? `: ${here.result}` : here.closed?.reason ? `: ${here.closed.reason}` : ""}` : `- Task ${id} is ${state}. A person has moved it to another space, so what came of it is not for you to see.`));
  const waited = `You waited: ${wait.reason}`;
  switch (wait.closedCause) {
    case "answered":
      return [`${describeActor(wait.outcome!.by)} answered your question.`, `Question: ${wait.outcome!.question}`, `Answer: ${wait.outcome!.answer}`];
    case "check":
      return [`The check ${wait.check!.name} is true. ${waited}`, `Evidence: ${JSON.stringify(wait.evidence?.evidence ?? null)}`];
    case "stuck":
      return [`What you waited for cannot finish by itself. ${waited}`, ...wait.note!.split("\n").map((line) => `- ${line}`), "Go on without it, or wait again if a person has to act first."];
    case "deadline":
      switch (wait.kind) {
        case "check":
          return [
            `The deadline of your wait passed and the check ${wait.check!.name} has not become true. That is not a success: look yourself, then decide. ${waited}`,
            `Last evidence: ${wait.evidence ? JSON.stringify(wait.evidence.error ?? wait.evidence.evidence) : "the check never ran"}`,
          ];
        case "decision":
          return [`Nobody answered your question until ${wait.until}, so nothing has been decided: ${wait.reason}`, "Look whether it still matters. Go on without what it was about, or ask again."];
        default:
          return [`The deadline of your wait passed before the tasks were done. ${waited}`, ...tasks()];
      }
    case "due":
      return wait.kind === "time" ? [`The time you waited for has come. ${waited}`] : [`What you waited for is done. ${waited}`, ...tasks()];
    case "handback":
      return ["A person took over your session in a terminal and handed it back with this note:", wait.note ?? ""];
    case "resumed":
      return [`A person sent the task back to work. It had been waiting for ${wait.sentence}.`];
    case "restart":
      return [`A person restarted the task with an empty context. It had been waiting for ${wait.sentence}.`];
    case "message":
      if (wait.kind !== "person") return [`Somebody wrote to you while you waited; see the messages below. If there is none, it was taken back. ${waited}`, "What you waited for has not come. If you still need it, wait for it again."];
      return ["Somebody replied; see the messages below. If there is none, it was taken back."];
    default:
      return [];
  }
}

/** One line for lists: how a turn ended. */
export function describeTurn(turn: Turn): string {
  return `${turn.exit ?? "running"}${turn.ending ? ` → ${turn.ending.kind}` : ""}${turn.diagnostic ? ` (${turn.diagnostic})` : ""}`;
}
