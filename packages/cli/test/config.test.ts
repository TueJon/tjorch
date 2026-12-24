import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOGUE } from "@tjorch/runner";
import { parse, stringify } from "smol-toml";
import { describe, expect, it } from "vitest";
import { TEXT_LIMITS } from "@tjorch/core";
import { loadConfig, loadMachineConfig, machineConfig, readConfig, readMachineConfig } from "../src/config.js";

describe("config.toml", () => {
  it("is written on first use, and says the defaults that apply without it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tjorch-config-"));
    const { agents, ...written } = loadConfig(dir);
    const { agents: none, ...defaults } = readConfig({});
    expect(written).toEqual(defaults);
    expect(Object.keys(agents)).toEqual(["claude", "codex"]);
    expect(loadConfig(dir)).toEqual({ agents, ...written }); // the file is there now
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toContain("maxParallel = 2");
  });

  it("takes every agent of the catalogue as `tjorch agents` says to write it, and writes the first two itself", () => {
    const { agents } = loadConfig(mkdtempSync(join(tmpdir(), "tjorch-config-")));
    for (const { name, config } of CATALOGUE) {
      expect(readConfig(parse(stringify({ agents: { [name]: config } }))).agents[name]).toEqual(config);
      if (agents[name]) expect(agents[name]).toEqual(config);
    }
  });

  it("stops the start when a setting is misspelt, malformed or names what does not exist", () => {
    const refusal = (text: string) => {
      try {
        readConfig(parse(text));
      } catch (err) {
        return (err as Error).message;
      }
      return "accepted";
    };
    expect(refusal("maxParalel = 4")).toBe('config.toml: there is no setting "maxParalel"');
    expect(refusal('maxParallel = "4"')).toBe("config.toml: maxParallel must be a number");
    expect(refusal('plugins = "a.js"')).toBe("config.toml: plugins must be a list");
    expect(refusal("holdSeconds = -1")).toBe("config.toml: holdSeconds must not be negative");
    expect(refusal("[agents.x]\nadapter = 'claude'")).toBe("config.toml: agents.x.command is missing");
    expect(refusal("[agents.x]\ncommand = 'x'\nadapter = 'clude'")).toBe('config.toml: agents.x.adapter is "clude", which tjorch does not know');
    expect(refusal("[agents.x]\ncommand = 'x'\npermissions = 'allow'")).toContain('is for the adapter "acp"');
    expect(refusal("[agents.x]\ncommand = 'x'\nadapter = 'acp'\npermissions = 'yes'")).toContain('must be "allow" or "reject"');
    expect(refusal("[agents.x]\ncommand = 'x'\nusr = 'agent'")).toContain('there is no setting "usr" in [agents.x]');
    expect(refusal("[agents.x]\ncommand = 'x'\nuser = '-u root'")).toBe("config.toml: agents.x.user must be the name of a user");
    const two = (agent: string, rest = "") => refusal(`[agents.a]\ncommand = "x"\n${agent}\n[accounts.one]\nenv = { CODEX_HOME = "/one" }\n[accounts.two]\n${rest}`);
    expect(two('accounts = ["one", "tow"]')).toContain('agents.a: accounts names "tow", but there is no [accounts.tow]; there are: one, two');
    expect(two('accounts = "one"')).toContain('accounts must be a list of different names');
    expect(two('accounts = ["one", "two"]', 'env = { CODEX_HOME = "/one" }')).toContain('"one" and "two" are the same login');
    expect(two('account = "one"')).toContain('there is no setting "account"');
    expect(two('sharedSessions = "yes"')).toContain("sharedSessions must be true or false");
    expect(two("", "credits = -1")).toContain("accounts.two.credits must be the number of credits that are kept");
    expect(two("", "reserve = 20")).toContain("accounts.two.reserve must be a share from 0 to 1");
    expect(refusal("[accounts.x]\nreserv = 0.2")).toContain('there is no setting "reserv" in [accounts.x]');
    expect(refusal("defaultAgent = 'y'\n[agents.x]\ncommand = 'x'")).toBe('config.toml: defaultAgent is "y", but there is no [agents.y]');
    expect(refusal("[texts]\nresultLines = 100")).toContain('there is no setting "resultLines" in [texts]');
    expect(refusal("[texts]\nresultLine = 0")).toBe("config.toml: texts.resultLine must be a whole number of characters, 1 or more");
    expect(readConfig(parse("[texts]\nresultLine = 100")).texts).toEqual({ ...TEXT_LIMITS, resultLine: 100 });
    expect(refusal("turnBudget = 0\n[agents.x]\ncommand = 'x'")).toBe("accepted");
  });

  it("tells the settings of the server from those of the machine with the agents", () => {
    const said = (read: () => unknown) => {
      try {
        return read();
      } catch (err) {
        return (err as Error).message;
      }
    };
    const agents = "maxParallel = 4\n[agents.x]\ncommand = 'x'";
    expect(said(() => readConfig(parse(`runner = false\n${agents}`)))).toBe("config.toml: with runner = false no agents work on this machine; maxParallel, agents belong into the config.toml of the machine they work on");
    expect(readConfig(parse("runner = false\nport = 1"))).toMatchObject({ runner: false, port: 1, agents: {} });
    expect([readConfig(parse("runner = false\nminFreeGb = 5")).minFreeGb, readMachineConfig(parse(`minFreeGb = 5\n${agents}`)).minFreeGb]).toEqual([5, 5]); // each has a disk
    expect(said(() => readMachineConfig(parse(`port = 1\n${agents}`)))).toBe("config.toml: the server of this machine is somewhere else; port belongs into the config.toml over there");
    expect(readMachineConfig(parse(agents))).toEqual({ minFreeGb: 2, keepFilesDays: null, dock: undefined, maxParallel: 4, directories: ["/"], terminals: true, probes: true, passEnv: [], accounts: {}, defaultAgent: "x", agents: { x: { command: "x" } } });
    expect([readConfig(parse("keepFilesDays = 9")).keepFilesDays, readMachineConfig(parse("keepFilesDays = 9")).keepFilesDays, readConfig({}).keepFilesDays]).toEqual([9, 9, null]); // and files on it
    expect(readMachineConfig(parse('directories = ["~/code", "~", "/srv"]\nterminals = false'))).toMatchObject({ directories: [join(homedir(), "code"), homedir(), "/srv"], terminals: false, probes: true });
    expect(readMachineConfig(parse("directories = []")).directories).toEqual([]);
    expect(said(() => readMachineConfig(parse('directories = ["code"]')))).toBe('config.toml: directories has "code", which must begin with / or ~/');
    expect(said(() => readMachineConfig(parse('directories = "/srv"')))).toBe("config.toml: directories must be a list");
    expect(said(() => readMachineConfig(parse('probes = "no"')))).toContain("probes must be");
    expect(said(() => readMachineConfig(parse("[agents.x]")))).toBe("config.toml: agents.x.command is missing");
    expect(said(() => readMachineConfig(parse("maxParalel = 4")))).toBe('config.toml: there is no setting "maxParalel"');

    const dir = mkdtempSync(join(tmpdir(), "tjorch-config-"));
    const before = machineConfig(dir);
    expect(existsSync(join(dir, "config.toml"))).toBe(false);
    expect(loadMachineConfig(dir)).toEqual(before);
    expect(machineConfig(dir)).toEqual(before); // out of the file now
    expect(before.agents).toEqual(loadConfig(mkdtempSync(join(tmpdir(), "tjorch-config-"))).agents);
  });
});
