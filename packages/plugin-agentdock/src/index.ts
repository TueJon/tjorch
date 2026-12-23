/**
 * Lets tjorch tasks take their instructions from agentdock docks. Neither needs the other: agents are
 * started through `dock run`, so rules, skills, hooks, attached docks and their MCP servers are
 * agentdock's business, and tjorch keeps no knowledge about them.
 *
 *     plugins = ["@tjorch/plugin-agentdock"]
 *
 *     [plugin.agentdock]
 *     dock = "dock"               # the agentdock CLI; default "dock" on the PATH
 *     docks = ["work", "lab"]     # docks offered in lists; any registered dock can be used
 *
 * A task then names a dock, and the checkouts it writes by their full path:
 *
 *     tjorch task new "…" --provider agentdock --context work --writes /srv/checkouts/shop --worktree
 *
 * Context options: `with` (ids of docks to attach) and `mcp` (compose their MCP servers, default true).
 * What agentdock should offer to make this simpler is listed in docs/agentdock.md.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ContextProvider, ContextRef, TjorchPlugin } from "@tjorch/plugin-api";

const exec = promisify(execFile);

/** Agents for which agentdock knows how to add attached docks and MCP servers. */
const COMPOSED = ["claude", "codex"];

export interface AgentdockOptions {
  dock?: string;
  docks?: string[];
}

/** `dock run` and the docks a context attaches. */
function runArgs({ ref, options }: ContextRef): string[] {
  const attached = options.with ?? [];
  if (!Array.isArray(attached) || attached.some((id) => typeof id !== "string")) throw new Error('the context option "with" must be a list of dock ids');
  return ["run", ref, ...attached.flatMap((id: string) => ["--with", id]), ...(attached.length && options.mcp !== false ? ["--with-mcp"] : [])];
}

/** Where the dock lies: `dock run --dry-run` prints `cd <path> && …`, quoted for a shell if it has to be. */
function placeIn(command: string): string | null {
  const quoted = /^cd ((?:'[^']*'|"[^"]*"|[^\s'"])+) &&/m.exec(command)?.[1];
  return quoted?.replace(/'([^']*)'|"([^"]*)"/g, (_, single?: string, double?: string) => single ?? double ?? "") ?? null;
}

export function agentdockProvider({ dock = "dock", docks = [] }: AgentdockOptions = {}): ContextProvider {
  return {
    id: "agentdock",
    async list() {
      return docks.map((id) => ({ provider: "agentdock", ref: id, title: id }));
    },
    /** `dock run --dry-run` starts nothing; its exit code says whether the dock can be used here, and stderr why not. */
    async open(context) {
      const { stdout } = await exec(dock, [...runArgs(context), "--dry-run"]).catch((err: { stderr?: string; message: string }) => {
        throw new Error(err.stderr?.trim() || err.message);
      });
      return { directory: placeIn(stdout) };
    },
    async command(_cwd, request) {
      const args = runArgs(request.context);
      if (args.includes("--with") && !COMPOSED.includes(request.command)) {
        throw new Error(`agentdock attaches docks only to the commands ${COMPOSED.join(" and ")}, found by their name on the PATH; this agent's command is "${request.command}"`);
      }
      return {
        command: dock,
        args: [...args, "--agent", request.command, "--", ...request.args],
        cwd: homedir(), // `dock run` changes into the dock itself
        // One agentdock session per agent session, for turns and terminals alike. Unattended turns are nobody's working time.
        env: { AGENTDOCK_SESSION_ID: `tjorch-${request.sessionId}`, ...(request.mode === "headless" ? { AGENTDOCK_TIME_DISABLED: "1" } : {}) },
      };
    },
  };
}

const plugin: TjorchPlugin = {
  name: "agentdock",
  apiVersion: 2,
  register(api) {
    const { dock, docks } = api.config as AgentdockOptions;
    api.contexts.register(agentdockProvider({ dock, docks }));
  },
};

export default plugin;
