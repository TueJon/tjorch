import type { KnownRunner } from "@tjorch/client";
import { client, out, readOptions, UsageError } from "./context.js";

/** `tjorch runner …`: the machines with the agents. */
export async function runnerCommand(command: string, args: string[]): Promise<number> {
  const { positionals, values } = readOptions("runner", command, args, { name: { type: "string" }, replaces: { type: "string" }, json: { type: "boolean" } }, { list: [0, "json"], invite: [0, "name", "replaces", "json"], revoke: [1] });
  const api = client();
  switch (command) {
    case "list": {
      const answer = await api.runners();
      if (values.json) return out(JSON.stringify(answer, null, 2)), 0;
      if (answer.runners.length === 0) out("there is no machine with agents yet; `tjorch runner invite` lets one in");
      for (const runner of answer.runners) out(`${runner.name}: ${stateOf(runner)}`);
      return 0;
    }
    case "invite": {
      const { json, ...options } = values;
      const answer = await api.inviteRunner(options);
      if (json) return out(JSON.stringify(answer, null, 2)), 0;
      out(`tjorch runner pair ${answer.address} ${answer.code}\n\nRun this on the machine with the agents within ten minutes. The code works once, and whoever has it can give agents' work to a machine of theirs: send it to nobody else.`);
      return 0;
    }
    case "revoke": {
      if (!positionals[0]) throw new UsageError("`tjorch runner revoke` needs the name of a runner; `tjorch runner list` shows them");
      await api.revokeRunner(positionals[0]);
      out(`${positionals[0]} is not let in any more, and ends what it has running as soon as it hears of it. What has not been pushed stays on that machine.`);
      return 0;
    }
    default:
      throw new UsageError(`unknown command "runner ${command}"`);
  }
}

function stateOf({ builtIn, connected, seenAt, revokedAt, refused }: KnownRunner): string {
  if (revokedAt) return `revoked on ${revokedAt.slice(0, 10)}`;
  const parts = [connected ? "connected" : seenAt ? `not connected; let in last at ${seenAt}` : "has not connected so far"];
  if (builtIn) parts.push("part of the server");
  if (refused) parts.push(`turned away at ${refused.at} (tjorch ${refused.build}): ${refused.text}`);
  return parts.join("; ");
}
