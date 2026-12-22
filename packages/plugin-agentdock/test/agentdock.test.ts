import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PluginApi, Task, WorkspaceProvider } from "@tjorch/plugin-api";
import plugin, { agentdockProvider, parseDockTree } from "../src/index.js";

const TREE = `root         ~/root-dock  inherit=none  (Personal dock)
├── work         /srv/checkouts/work  inherit=none  attach=full  (Work bench (shared))
│   └── client-a     /srv/checkouts/client-a  inherit=rules
└── lab          ~/lab  inherit=none  (Lab)
`;

/** A stand-in for the agentdock CLI that answers `dock tree`. */
function fakeDock(output = TREE): string {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-dock-"));
  const file = join(dir, "dock");
  writeFileSync(file, `#!/bin/sh\n[ "$1" = tree ] || { echo "unexpected: $*" >&2; exit 2; }\ncat <<'TREE'\n${output}TREE\n`);
  chmodSync(file, 0o755);
  return file;
}

const task = { id: 7 } as Task;
const request = { agent: "claude", command: "claude", args: ["-p", "--resume", "abc"], taskId: 7, sessionId: 3 };

describe("agentdock provider", () => {
  it("reads the dock tree", () => {
    expect(parseDockTree(TREE)).toEqual([
      { id: "root", path: join(homedir(), "root-dock"), title: "Personal dock" },
      { id: "work", path: "/srv/checkouts/work", title: "Work bench (shared)" },
      { id: "client-a", path: "/srv/checkouts/client-a", title: "client-a" },
      { id: "lab", path: join(homedir(), "lab"), title: "Lab" },
    ]);
    expect(parseDockTree("usage: dock [-h]\n\nno docks registered\n")).toEqual([]);
  });

  it("lists docks as workspaces and leases a dock's checkout", async () => {
    const provider = agentdockProvider({ dock: fakeDock() });
    expect((await provider.list("jo")).map((w) => `${w.provider}:${w.ref} ${w.path}`)).toContain("agentdock:work /srv/checkouts/work");
    expect(await provider.acquire("work", task)).toEqual({ cwd: "/srv/checkouts/work", lockKey: "/srv/checkouts/work", data: { dock: "work" } });
    await expect(provider.acquire("nope", task)).rejects.toThrow(/knows no dock "nope"/);
  });

  it("starts the agent itself, never a wrapper around it, for turns and terminals alike", async () => {
    const provider = agentdockProvider({ dock: fakeDock() });
    const lease = await provider.acquire("work", task);
    expect(await provider.command(lease, { ...request, mode: "headless" })).toEqual({
      command: "claude",
      args: ["-p", "--resume", "abc"],
      cwd: "/srv/checkouts/work",
      env: { AGENTDOCK_SESSION_ID: "tjorch-3", AGENTDOCK_TIME_DISABLED: "1" },
    });
    expect(await provider.command(lease, { ...request, mode: "terminal" })).toMatchObject({ command: "claude", cwd: "/srv/checkouts/work", env: { AGENTDOCK_SESSION_ID: "tjorch-3" } });
  });

  it("fails with agentdock's own message when the CLI is missing", async () => {
    await expect(agentdockProvider({ dock: "/nonexistent/dock" }).list("jo")).rejects.toThrow(/ENOENT/);
  });

  it("registers itself as a workspace provider through the plugin API", async () => {
    const registered: WorkspaceProvider[] = [];
    await plugin.register({ config: { dock: fakeDock() }, workspaces: { register: (p: WorkspaceProvider) => registered.push(p) } } as unknown as PluginApi);
    expect(registered.map((p) => p.id)).toEqual(["agentdock"]);
    expect(await registered[0]!.list("jo")).toHaveLength(4);
  });
});
