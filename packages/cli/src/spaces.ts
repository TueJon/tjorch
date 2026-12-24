import type { SpaceDock, SpaceMove } from "@tjorch/client";
import { leftBehind } from "@tjorch/core";
import { describeMachine, machineNames } from "./away.js";
import { agreed, client, inTurn, needText, out, readOptions, UsageError } from "./context.js";
import { readWorktree } from "./place.js";

const FIELDS = ["title", "entry", "with", "on-request", "member", "agent", "model", "language", "worktree", "in-place"] as const;

export async function spaceCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError("spaces are made by a person, not from inside a turn");
  const { values, positionals } = readOptions(
    "space",
    command,
    args,
    { title: { type: "string" }, runner: { type: "string" }, entry: { type: "string" }, with: { type: "string", multiple: true }, "on-request": { type: "string", multiple: true }, member: { type: "string", multiple: true }, agent: { type: "string" }, model: { type: "string" }, language: { type: "string" }, worktree: { type: "boolean" }, "in-place": { type: "boolean" }, yes: { type: "boolean" } },
    { list: [0], show: [1], new: [1, ...FIELDS, "runner"], update: [1, ...FIELDS, "runner", "yes"] },
  );
  const api = client();
  const id = () => needText(positionals[0], "the id of a space");
  const docks: SpaceDock[] | undefined = values.with || values["on-request"] ? [...(values.with ?? []).filter(Boolean).map((id) => ({ id, attach: "always" as const })), ...(values["on-request"] ?? []).map((id) => ({ id, attach: "on_request" as const }))] : undefined;
  const fields = { members: values.member, docks, agent: values.agent, model: values.model, language: values.language, worktree: readWorktree(values) };
  switch (command) {
    case "list": {
      const on = machineNames((await api.status()).runners);
      for (const s of (await api.spaces()).spaces) out(`${s.id.padEnd(16)}  ${s.title}${s.owner ? "  (your own)" : `  (${s.members.join(", ")})`}  starts in ${s.dock}${on(s.id)}${s.docks.length ? `, reaches ${s.docks.map((d) => d.id).join(", ")}` : ""}`);
      return 0;
    }
    case "show": {
      const { space: s } = await api.space(id());
      out(`space ${s.id} (revision ${s.revision}): ${s.title}`);
      out(`members:   ${s.members.join(", ")}`);
      const { runners } = await api.status();
      if (runners.length > 1) out(`machine:   ${describeMachine(runners.find(({ id }) => id === s.runner)!)}`);
      out(`starts in: ${s.dock}`);
      for (const d of s.docks) out(`reaches:   ${d.id}, ${d.attach === "always" ? "always attached" : "on request"}`);
      out(`agent:     ${s.agent ?? "the server's default"}${s.model ? ` (${s.model})` : ""}`);
      out(`language:  ${s.language ?? "nothing said"}`);
      out(`tasks work: ${s.worktree ? "in a git worktree of their own" : "in the checkout itself"}, unless they say otherwise`);
      return 0;
    }
    case "new": {
      const { space } = await api.createSpace({ ...fields, runner: values.runner, id: id(), title: values.title ?? id(), dock: needText(values.entry, "--entry <dock>, where every task starts") });
      out(`space ${space.id} created; its tasks start in ${space.dock}`);
      return 0;
    }
    case "update": {
      const { runner: from, revision } = (await api.space(id())).space;
      const its = values.runner === undefined ? undefined : (await api.status()).runners.find((r) => r.id === from);
      let move: SpaceMove | null = null;
      if (its && ![its.id, its.name].includes(values.runner!)) {
        move = await api.spaceMove(id(), { runner: values.runner!, dock: values.entry, docks: docks?.map((dock) => dock.id), agent: values.agent, model: values.model });
        for (const line of whatItMeans(move, its.name)) out(line);
        if (move.refused.length) throw new UsageError(`the space "${id()}" cannot go to ${move.name} now, and nothing has been changed: ${move.refused.join("; ")}`);
        if (!values.yes && !process.stdin.isTTY) throw new UsageError("nothing has been changed; --yes says that this is meant");
        if (!values.yes && !(await agreed(`Take the space "${id()}" to ${move.name}?`))) throw new UsageError("nothing has been changed");
      }
      const { space } = await api.updateSpace(id(), { ...fields, title: values.title, dock: values.entry, runner: values.runner, revision });
      out(move ? `space ${space.id} is on ${move.name} now; its tasks start in ${space.dock}` : `space ${space.id} updated`);
      return 0;
    }
    default:
      process.stderr.write(`tjorch: unknown command "space ${command}"\n`);
      return 2;
  }
}

/** What a person should know before a space goes to another machine. */
function whatItMeans(move: SpaceMove, from: string): string[] {
  if (move.refused.length) return [];
  return [
    `Tasks, notes, questions and automations go along to ${move.name}; the contexts of the agents do not: each goes on from its notes.`,
    ...move.places.map((place) => `works in:     ${place.from} on ${from}, then ${place.to} on ${move.name}`),
    ...move.missing.map((what) => `missing:      ${what}`),
    ...move.left.flatMap(({ task, title, checkouts }) => checkouts.map((checkout) => `stays behind: task ${task} "${title}": ${leftBehind(checkout)}`)),
    ...(move.away === null ? [] : [`stays behind: whatever has not been pushed. Nobody can say what that is: ${move.away}`]),
  ];
}
