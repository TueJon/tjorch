// Everything a run of the tests writes lies in one directory, which is gone when the run is over: `tmpdir()` in the
// tests, in the servers and agents they start and in git is this one. TJORCH_TEST_KEEP=1 leaves it there to look at.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Ends what still runs with this directory in its environment or arguments, and removes it. Some files may belong to a
 * subordinate id of this account (user.test.ts), which is root over them in a namespace of its own.
 */
const CLEAN = `
for file in $(grep -lsF "$1/" /proc/[0-9]*/environ /proc/[0-9]*/cmdline); do process=\${file#/proc/}; kill -9 "\${process%/*}"; done
rm -rf "$1" || unshare -U --map-auto --map-root-user rm -rf "$1"`;

export default function setup(): () => void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "tjorch-test-")); // on a Mac the usual one is a link, and git and `pwd` say where it leads
  chmodSync(root, 0o755); // the agent that runs as another user has to get to its files
  const env = { ...process.env }; // without this directory, or the cleaning would end itself
  const keep = Boolean(process.env.TJORCH_TEST_KEEP);
  if (!keep) {
    // Its input ends with this process, however that ends: by Ctrl-C, a signal or a crash.
    const watcher = spawn("sh", ["-c", `cat >/dev/null; ${CLEAN}`, "sh", root], { detached: true, env, stdio: ["pipe", "ignore", "ignore"] });
    watcher.unref();
    (watcher.stdin as unknown as { unref(): void }).unref();
  }
  process.env.TMPDIR = root;
  // The docks of whoever runs the tests are none of their business.
  process.env.AGENTDOCK_REGISTRY = join(root, "registry.json");
  process.env.AGENTDOCK_STATE_DIR = join(root, "agentdock-state");
  // Nor whether this machine falls asleep, nor their agents and services: a test that needs some puts its own in front.
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of ["systemd-inhibit", "caffeinate"]) writeFileSync(join(bin, name), "#!/bin/sh\nexec cat\n", { mode: 0o755 });
  for (const name of ["claude", "codex", "systemctl", "loginctl", "journalctl", "launchctl", "pmset"]) writeFileSync(join(bin, name), `#!/bin/sh\necho "${name}: not in the tests" >&2\nexit 1\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  return () => {
    if (keep) console.log(`what the tests wrote is in ${root}`);
    else spawnSync("sh", ["-c", CLEAN, "sh", root], { env, stdio: "ignore" });
  };
}
