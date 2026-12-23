/**
 * agentdock, as tjorch uses it. Every task starts in a dock: a workspace with instructions, skills,
 * hooks and tools of its own. A pinned copy of agentdock (`agentdock/`, unchanged) comes along, so
 * there is nothing to install but Python. Agents are started through `dock run`; what a dock gives
 * them is agentdock's business, and tjorch keeps no knowledge about it.
 *
 * The docks are those of the user the server runs as: tjorch reads the same registry as a `dock` that
 * is installed beside it. docs/agentdock.md says what is used and what is missing.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { DockInfo, Docks } from "@tjorch/core";

/** The release in `agentdock/`: tag v0.4.0, commit 9c3af35. */
export const AGENTDOCK_VERSION = "0.4.0";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../agentdock/bin");
const PYTHON = "python3";

/** Agents for which agentdock knows how to add attached docks and MCP servers. The brief tells the others where the docks lie. */
const COMPOSED = ["claude", "codex"];

export interface Agentdock extends Docks {
  readonly binDir: string;
  /** Makes sure that agentdock can run at all. */
  check(): Promise<void>;
  /** The dock in a directory. Makes one if there is none yet, and returns its id. */
  ensure(directory: string): Promise<string>;
}

export function agentdock({ registry = registryPath(), python = PYTHON }: { registry?: string; python?: string } = {}): Agentdock {
  const env = { AGENTDOCK_REGISTRY: registry };
  const dock = async (...args: string[]): Promise<string> => {
    // -B: nothing is written into the installed package.
    return (await promisify(execFile)(python, ["-B", join(BIN, "dock"), ...args], { env: { ...process.env, ...env, AGENTDOCK_DISABLE: "" } }).catch((err: { stderr?: string; message: string }) => {
      throw new Error(err.stderr?.trim() || err.message);
    })).stdout;
  };
  const list = (): DockInfo[] => Object.entries(readRegistry(registry)).flatMap(([id, entry]) => {
    if (typeof entry?.path !== "string") return [];
    const directory = expand(entry.path);
    const manifest = readManifest(directory);
    if (!manifest) return []; // its checkout is gone
    return [{ id, title: typeof manifest.title === "string" ? manifest.title : id, directory, attachable: manifest.isolated !== true && (entry.attach === "read" || entry.attach === "full") }];
  });
  const runArgs = (id: string, docks: string[]) => ["run", id, ...docks.flatMap((other) => ["--with", other]), ...(docks.length ? ["--with-mcp"] : [])];

  return {
    binDir: BIN,
    list,
    find: (id) => list().find((d) => d.id === id),
    async check() {
      const version = await promisify(execFile)(python, ["-c", "import sys; print('%d.%d' % sys.version_info[:2])"]).then(({ stdout }) => stdout.trim(), () => null);
      const [major = 0, minor = 0] = (version ?? "").split(".").map(Number);
      if (major !== 3 || minor < 9) throw new Error(`tjorch needs Python 3.9 or newer as ${python} on the PATH, because agentdock, which gives every task its instructions and tools, is a Python program. ${version ? `Found ${version}` : "There is none"}. Install it and start again; nothing has been changed.`);
    },
    async ensure(directory) {
      mkdirSync(directory, { recursive: true });
      const path = realpathSync(directory);
      const known = list().find((d) => existsSync(d.directory) && realpathSync(d.directory) === path);
      if (known) return known.id;
      const registered = readRegistry(registry);
      const taken = Object.keys(registered);
      // Somebody has deleted the directory to begin anew, and the registry still has it: it gets the same id again.
      const before = taken.find((id) => registered[id]?.path !== undefined && resolve(expand(String(registered[id]!.path))) === path);
      const own = readManifest(path)?.id ?? before;
      let id = typeof own === "string" ? own : "tjorch";
      if (typeof own !== "string") for (let n = 2; taken.includes(id); n++) id = `tjorch-${n}`;
      await dock("init", "--id", id, "--title", "tjorch", "--dir", path);
      for (const [name, text] of Object.entries(FIRST_FILES)) if (!existsSync(join(path, name))) writeFileSync(join(path, name), text);
      await dock("link", id, path, "--attach", "full");
      return id;
    },
    /** `dock run --dry-run` starts nothing; its exit code says whether the docks can be used here, and stderr why not. */
    async open(id, docks) {
      await dock(...runArgs(id, docks), "--dry-run");
      return { directory: list().find((d) => d.id === id)!.directory };
    },
    async command(cwd, { dock: id, docks, command, args, mode, sessionId }) {
      // `dock run` changes into the dock itself.
      const elsewhere = cwd === list().find((d) => d.id === id)?.directory ? [] : ["-c", START_IN, cwd];
      return {
        command: python,
        args: ["-B", ...elsewhere, join(BIN, "dock"), ...runArgs(id, COMPOSED.includes(command) ? docks : []), "--agent", command, "--", ...args],
        cwd: "/",
        // One agentdock session per agent session, for turns and terminals alike. Unattended turns are nobody's working time.
        env: { ...env, AGENTDOCK_SESSION_ID: `tjorch-${sessionId}`, ...(mode === "headless" ? { AGENTDOCK_TIME_DISABLED: "1" } : {}) },
      };
    },
  };
}

/**
 * `dock run` starts agents in the directory of the dock and knows no other. A task with a worktree of its own starts
 * there, with all that the dock gives it: this program is `dock`, but goes to the directory in its first argument
 * right before it becomes the agent. docs/agentdock.md has what would make it superfluous.
 */
const START_IN = `import os, runpy, sys
cwd, sys.argv = sys.argv[1], sys.argv[2:]
become = os.execvpe
def start(file, args, env):
    os.chdir(cwd)
    become(file, args, {**env, "PWD": cwd})
os.execvpe = start
runpy.run_path(sys.argv[0], run_name="__main__")`;

/** What the first dock begins with. */
const FIRST_FILES = {
  "AGENTS.md": `# The first dock

Every task that has nothing else starts in this directory, and its agent reads this file first. Write here
what an agent has to know whatever it works on: who you are, how you like things done, where your projects lie.
Keep it short; it costs room in every session.

A second dock, for a team or a customer, is any directory you make one with \`dock init\` and \`dock link\`.
`,
  "CLAUDE.md": "@AGENTS.md\n",
};

/** Where agentdock keeps the docks of this user; the same rule as its own. */
function registryPath(): string {
  const { AGENTDOCK_REGISTRY, XDG_CONFIG_HOME } = process.env;
  if (AGENTDOCK_REGISTRY) return expand(AGENTDOCK_REGISTRY);
  return join(XDG_CONFIG_HOME?.startsWith("/") ? XDG_CONFIG_HOME : join(homedir(), ".config"), "agentdock", "registry.json");
}

const expand = (path: string): string => path.replace(/^~(?=\/|$)/, homedir());

const readJson = (file: string): Record<string, unknown> | null => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>) : null);

function readRegistry(file: string): Record<string, { path?: unknown; attach?: unknown } | undefined> {
  return (readJson(file)?.docks ?? {}) as Record<string, { path?: unknown; attach?: unknown }>;
}

function readManifest(directory: string): Record<string, unknown> | null {
  try {
    return readJson(join(directory, "agentdock.json"));
  } catch {
    return null; // agentdock says what is wrong with it when it is used
  }
}
