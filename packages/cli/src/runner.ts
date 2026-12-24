import type { KnownRunner } from "@tjorch/client";
import { agreed, client, out, readOptions, UsageError } from "./context.js";
import { AGENTS_MACHINE, print, reportOn } from "./report.js";

/** `tjorch runner …`: the machines with the agents, as the server knows them. */
export async function runnerCommand(command: string, args: string[]): Promise<number> {
  const { positionals, values } = readOptions("runner", command, args, { name: { type: "string" }, replaces: { type: "string" }, json: { type: "boolean" }, yes: { type: "boolean" } }, { list: [0, "json"], default: [1], invite: [0, "name", "replaces", "json"], revoke: [1], lost: [1, "yes"] });
  const api = client();
  const named = () => {
    if (!positionals[0]) throw new UsageError(`\`tjorch runner ${command}\` needs the name of a runner; \`tjorch runner list\` shows them`);
    return positionals[0];
  };
  switch (command) {
    case "list": {
      const answer = await api.runners();
      if (values.json) return out(JSON.stringify(answer, null, 2)), 0;
      if (answer.runners.length === 0) out("there is no machine with agents yet; `tjorch runner invite` lets one in");
      const several = answer.runners.filter(({ revokedAt }) => !revokedAt).length > 1;
      for (const runner of answer.runners) out(`${runner.name}: ${stateOf(runner)}${several && runner.default ? "; new spaces begin here" : ""}`);
      return 0;
    }
    case "default": {
      const name = named();
      await api.makeRunnerDefault(name);
      out(`new spaces begin on ${name}; those that exist stay where they are`);
      return 0;
    }
    case "invite": {
      const { json, ...options } = values;
      const answer = await api.inviteRunner(options);
      const run = `tjorch runner pair ${answer.address} ${answer.code}`;
      if (json) {
        const { runners } = await api.runners();
        return print({ ...reportOn(runners.some(({ builtIn }) => builtIn) ? "single" : "server"), ok: true, next: [{ on: AGENTS_MACHINE, run, until: answer.until }] }, true);
      }
      out(`${run}\n\nRun this on the machine with the agents within ten minutes. The code works once, and whoever has it can give agents' work to a machine of theirs: send it to nobody else.`);
      return 0;
    }
    case "revoke": {
      const name = named();
      await api.revokeRunner(name);
      out(`${name} is not let in any more, and ends what it has running as soon as it hears of it. Until then its agents may go on, and may push. What has not been pushed stays on that machine.`);
      return 0;
    }
    case "lost": {
      const name = named();
      if (!values.yes) {
        const facts = `The turns that run on ${name} end here, and their tasks go to you. Its agents may still be running, and may still push. If it comes back, it ends them before it starts anything.`;
        if (!process.stdin.isTTY) throw new UsageError(`${facts} --yes says that this is meant`);
        out(facts);
        if (!(await agreed("Give up what runs there?"))) throw new UsageError("nothing has been changed");
      }
      const { tasks } = await api.declareRunnerLost(name);
      out(tasks.length > 0 ? `given up: ${tasks.map((id) => `task ${id}`).join(", ")}` : `nothing was running on ${name}`);
      return 0;
    }
    default:
      throw new UsageError(`unknown command "runner ${command}"`);
  }
}

function stateOf({ builtIn, connected, clockMs, seenAt, revokedAt, refused }: KnownRunner): string {
  if (revokedAt) return `revoked on ${revokedAt.slice(0, 10)}`;
  const parts = [connected ? "connected" : seenAt ? `not connected; heard of last at ${seenAt}` : "has not connected so far"];
  if (builtIn) parts.push("part of the server");
  if (Math.abs(clockMs ?? 0) > 60_000) parts.push(`its clock is ${Math.round(Math.abs(clockMs!) / 60_000)} min ${clockMs! > 0 ? "ahead" : "behind"}`);
  if (refused) parts.push(`turned away at ${refused.at} (tjorch ${refused.build}): ${refused.text}`);
  return parts.join("; ");
}
