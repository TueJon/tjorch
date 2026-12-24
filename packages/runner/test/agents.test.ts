// What tjorch says about its agents comes from asking their programs, never from looking at a login.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Accounts, Engine, openDb } from "@tjorch/core";
import { Agents } from "../src/agents.js";
import { CATALOGUE, type AgentConfig, type Login } from "../src/index.js";

function setup(agents: Record<string, AgentConfig>, logins: Record<string, Login> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-agents-"));
  const program = (name: string, script: string) => writeFileSync(join(dir, name), `#!/bin/sh\necho "$0 $*" >> ${dir}/asked\n${script}\n`, { mode: 0o755 });
  const registry = new Accounts(new Engine(openDb(":memory:")));
  const path = `${dir}:/usr/bin:/bin`;
  const programs = new Agents({ agents: Object.fromEntries(Object.entries(agents).map(([name, a]) => [name, { ...a, env: { PATH: path, ...a.env } }])), logins, environment: () => ({}), timeoutMs: 500 });
  /** As the server says it, which knows what is used up. */
  const known = { list: async (fresh = false) => registry.judge(await programs.list(fresh), () => 0), models: (agent: string) => programs.models(agent), offered: () => programs.offered() };
  return { dir, known, registry, program, asked: () => readFileSync(join(dir, "asked"), "utf8").trim().split("\n").length };
}

describe("an agent", () => {
  it("is usable when it is installed and logged in, and otherwise says what a person has to do", async () => {
    const { known, program, dir } = setup({ codex: { adapter: "codex", command: "codex" }, work: { adapter: "codex", command: "codex", accounts: ["work"] }, gone: { adapter: "claude", command: "claude" } }, { work: { env: { CODEX_HOME: "/home/me/.codex-work" } } });
    program("codex", '[ "$1 $2" = "login status" ] || exit 9; [ -z "$CODEX_HOME" ]');
    const [codex, work, gone] = await known.list();
    expect(codex).toMatchObject({ name: "codex", title: "Codex", path: join(dir, "codex"), accounts: [{ name: "codex", loggedIn: true, problem: null }], usable: true });
    expect(work).toMatchObject({ accounts: [{ name: "work", loggedIn: false }], usable: false, problem: "not logged in; a person does that with: CODEX_HOME=/home/me/.codex-work codex login" });
    expect(gone).toMatchObject({ path: null, accounts: [{ loggedIn: null }], usable: false, problem: 'not installed: there is no program "claude"' });
  });

  it("is not logged in when its program finds no login, whatever the exit code; one that cannot be asked is not judged", async () => {
    const { known, program } = setup({ opencode: { adapter: "opencode", command: "opencode" }, mine: { command: "mine" }, asks: { command: "mine", login: "mine enter", loginCheck: ["whoami"] }, slow: { command: "slow", loginCheck: ["x"] } });
    program("opencode", "[ $1 = run ] && echo --standalone || echo '[]'");
    program("mine", "exit 1");
    program("slow", "exec sleep 5");
    const [opencode, mine, asks, slow] = await known.list();
    expect(opencode).toMatchObject({ accounts: [{ loggedIn: false }], usable: false });
    expect(mine).toMatchObject({ title: null, accounts: [{ loggedIn: null }], usable: true, problem: null });
    expect(asks).toMatchObject({ accounts: [{ loggedIn: false }], problem: "not logged in; a person does that with: mine enter" });
    expect(slow).toMatchObject({ accounts: [{ loggedIn: null }], usable: true });
    program("opencode", "[ $1 = run ] && echo --standalone || echo '[{\"id\":\"acme\"}]'");
    expect((await known.list())[0]!.accounts[0]!.loggedIn).toBe(false); // for a minute
    expect((await known.list(true))[0]!.accounts[0]!.loggedIn).toBe(true); // asked anew
  });

  it("is called too old, not logged out, when it does not know what tjorch needs of it", async () => {
    const { known, program } = setup({ opencode: { adapter: "opencode", command: "opencode" } });
    // OpenCode 1: an option it does not know makes it print its help and end with 1.
    program("opencode", 'case "$*" in "run --help") echo "  --auto  approve";; *) echo "opencode auth list" >&2; exit 1;; esac');
    expect((await known.list())[0]).toMatchObject({ usable: false, accounts: [{ loggedIn: null }], problem: "too old: tjorch needs OpenCode 2 (on npm: @opencode/cli) or newer" });
    program("opencode", 'case "$*" in "run --help") echo "  --standalone  alone";; *) echo "[{}]";; esac');
    expect((await known.list(true))[0]).toMatchObject({ usable: true, accounts: [{ loggedIn: true }], problem: null });
  });

  it("is not usable while its account is used up", async () => {
    const { known, registry, program } = setup({ mine: { command: "mine" } });
    program("mine", "");
    const resetAt = new Date(Date.now() + 60_000).toISOString();
    registry.note("mine", { quotas: [{ window: "5h", used: 1, resetAt, seenAt: new Date().toISOString() }] });
    expect((await known.list())[0]).toMatchObject({ usable: false, problem: `the quota of the account "mine" (5h) is used up, until ${resetAt}` });
  });

  it("is usable while one of its accounts is, and says what is wrong with the others", async () => {
    const { known, program } = setup({ codex: { adapter: "codex", command: "codex", accounts: ["one", "two"] } }, { one: { env: { CODEX_HOME: "/one" } }, two: { env: { CODEX_HOME: "/two" } } });
    program("codex", '[ "$CODEX_HOME" = /two ]');
    const away = "not logged in; a person does that with: CODEX_HOME=/one codex login";
    expect((await known.list())[0]).toMatchObject({ usable: true, problem: null, accounts: [{ name: "one", problem: away }, { name: "two", loggedIn: true, problem: null }] });
    program("codex", "exit 1");
    expect((await known.list(true))[0]).toMatchObject({ usable: false, problem: `one: ${away}; two: not logged in; a person does that with: CODEX_HOME=/two codex login` });
  });

  it("lists its models, one per line or as JSON", async () => {
    const { known, program } = setup({ opencode: { adapter: "opencode", command: "opencode" }, codex: { adapter: "codex", command: "codex" }, other: { command: "other" }, broken: { command: "broken", listModels: ["models"] } });
    program("opencode", "echo acme/big; echo acme/small");
    program("codex", 'echo \'{"models":[{"slug":"large"},{"slug":"small"}]}\'');
    program("broken", "echo no network >&2; exit 1");
    expect(await known.models("opencode")).toEqual(["acme/big", "acme/small"]);
    expect(await known.models("codex")).toEqual(["large", "small"]);
    await expect(known.models("other")).rejects.toThrow(/does not know how to ask/);
    await expect(known.models("broken")).rejects.toThrow('"broken" did not say which models it has: no network');
    await expect(known.models("nope")).rejects.toThrow('no agent named "nope"');
  });

  it("is offered from the catalogue while nobody has configured it", async () => {
    const { known } = setup({ mine: { adapter: "opencode", command: "/opt/bin/opencode" } });
    expect((await known.offered()).map((o) => o.name)).toEqual(CATALOGUE.map((k) => k.name).filter((name) => name !== "opencode"));
  });
});
