import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
/**
 * What an agent gets of the runner's own environment. Everything else (tokens of bots, credentials
 * of plugins) stays with the runner unless `passEnv` in the configuration names it.
 */
const PASSED = [
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LANGUAGE", "LC_*", "TZ", "TERM", "COLORTERM", "TMPDIR", "XDG_*", "SSH_AUTH_SOCK",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
];

export interface EnvironmentOptions {
  /** Further names to pass on; `NAME_*` passes all that begin with `NAME_`. */
  passEnv?: string[];
  /** Directories with the `tjorch` and the `dock` command; put first on the PATH. */
  binDirs?: string[];
  /** The user the agent runs as, if it is not the runner's. */
  user?: string | null;
}

/** What belongs to the runner's user and is wrong, or none of the business, of another one. */
const PERSONAL = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "XDG_*", "SSH_AUTH_SOCK"];

/**
 * The environment of a turn and of a terminal: what is passed on, then the agent's configuration,
 * what agentdock adds and the identity, each over the one before.
 */
export function agentEnvironment(options: EnvironmentOptions, ...layers: Array<Record<string, string> | undefined>): Record<string, string> {
  const names = [...PASSED.filter((name) => !options.user || !PERSONAL.includes(name)), ...(options.passEnv ?? [])];
  const passed = Object.entries(process.env).filter(([name]) => names.some((n) => (n.endsWith("*") ? name.startsWith(n.slice(0, -1)) : n === name)));
  const env: Record<string, string> = Object.assign(Object.fromEntries(passed), ...layers);
  if (options.binDirs?.length) env.PATH = [...options.binDirs, env.PATH].filter(Boolean).join(":");
  return env;
}

/** Whether a program is on the PATH of this process. */
export const onPath = (name: string): boolean => (process.env.PATH ?? "").split(delimiter).some((dir) => executable(join(dir, name)));

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
