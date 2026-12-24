import type { SpaceDock } from "@tjorch/client";
import { describeMachine, machineNames } from "./away.js";
import { client, inTurn, needText, out, readOptions, UsageError } from "./context.js";
import { readWorktree } from "./place.js";

const FIELDS = ["title", "entry", "with", "on-request", "member", "agent", "model", "language", "worktree", "in-place"] as const;

export async function spaceCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError("spaces are made by a person, not from inside a turn");
  const { values, positionals } = readOptions(
    "space",
    command,
    args,
    { title: { type: "string" }, runner: { type: "string" }, entry: { type: "string" }, with: { type: "string", multiple: true }, "on-request": { type: "string", multiple: true }, member: { type: "string", multiple: true }, agent: { type: "string" }, model: { type: "string" }, language: { type: "string" }, worktree: { type: "boolean" }, "in-place": { type: "boolean" } },
    { list: [0], show: [1], new: [1, ...FIELDS, "runner"], update: [1, ...FIELDS] },
  );
  const api = client();
  const id = () => needText(positionals[0], "the id of a space");
  const docks: SpaceDock[] | undefined = values.with || values["on-request"] ? [...(values.with ?? []).map((id) => ({ id, attach: "always" as const })), ...(values["on-request"] ?? []).map((id) => ({ id, attach: "on_request" as const }))] : undefined;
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
      const { revision } = (await api.space(id())).space;
      const { space } = await api.updateSpace(id(), { ...fields, title: values.title, dock: values.entry, revision });
      out(`space ${space.id} updated`);
      return 0;
    }
    default:
      process.stderr.write(`tjorch: unknown command "space ${command}"\n`);
      return 2;
  }
}
