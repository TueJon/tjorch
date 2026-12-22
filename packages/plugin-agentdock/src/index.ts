/**
 * Runs tjorch tasks in agentdock docks. Neither needs the other: tjorch only asks this provider
 * where a dock lives and how to start an agent there, and agentdock keeps owning rules, skills,
 * hooks and consent.
 *
 *     plugins = ["@tjorch/plugin-agentdock"]
 *
 *     [plugin.agentdock]
 *     dock = "dock"        # the agentdock CLI; default "dock" on the PATH
 *
 * A task then names a dock: `tjorch task new "…" --provider agentdock --workspace <dock id>`.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TjorchPlugin, WorkspaceInfo, WorkspaceProvider } from "@tjorch/plugin-api";

const exec = promisify(execFile);

export interface Dock {
  id: string;
  path: string;
  title: string;
}

/**
 * Reads the output of `dock tree`: one dock per line, as `<id>  <path>  key=value…  (<title>)`,
 * indented with tree lines. agentdock has no machine-readable listing yet; when it gets one
 * (`dock inspect --json` is proposed), this function is the only thing to replace.
 */
export function parseDockTree(output: string): Dock[] {
  const docks: Dock[] = [];
  for (const line of output.split("\n")) {
    const match = /^[\s│├└─|`+-]*([A-Za-z0-9][\w.-]*)\s+(~?\/\S*)(?:\s+.*?)?(?:\s+\((.*)\))?\s*$/.exec(line);
    if (!match) continue;
    const path = match[2]!.startsWith("~") ? join(homedir(), match[2]!.slice(1)) : match[2]!;
    docks.push({ id: match[1]!, path, title: match[3] ?? match[1]! });
  }
  return docks;
}

export function agentdockProvider(options: { dock?: string } = {}): WorkspaceProvider {
  const docks = async (): Promise<Dock[]> => parseDockTree((await exec(options.dock ?? "dock", ["tree"])).stdout);
  return {
    id: "agentdock",
    async list(): Promise<WorkspaceInfo[]> {
      return (await docks()).map((d) => ({ provider: "agentdock", ref: d.id, title: d.title, path: d.path }));
    },
    async acquire(ref) {
      const dock = (await docks()).find((d) => d.id === ref);
      if (!dock) throw new Error(`agentdock knows no dock "${ref}" on this machine (see \`dock tree\`)`);
      return { cwd: dock.path, lockKey: dock.path, data: { dock: dock.id } };
    },
    /**
     * agentdock acts through the hooks of the agent CLI in the dock's checkout, so the agent is
     * started as it is, never wrapped a second time. The environment tells agentdock which session
     * this is, for a turn and for a terminal alike, and keeps its time tracking out of unattended turns.
     */
    async command(lease, request) {
      return {
        command: request.command,
        args: request.args,
        cwd: lease.cwd,
        env: { AGENTDOCK_SESSION_ID: `tjorch-${request.sessionId}`, ...(request.mode === "headless" ? { AGENTDOCK_TIME_DISABLED: "1" } : {}) },
      };
    },
    async release() {
      // A dock is a shared checkout; there is nothing to give back.
    },
  };
}

const plugin: TjorchPlugin = {
  name: "agentdock",
  apiVersion: 2,
  register(api) {
    api.workspaces.register(agentdockProvider({ dock: typeof api.config.dock === "string" ? api.config.dock : undefined }));
  },
};

export default plugin;
