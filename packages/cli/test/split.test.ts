import { userInfo } from "node:os";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { DEFAULT_MACHINE_CONFIG, newConfig, readConfigText, readMachineConfigText } from "../src/config.js";
import { joinConfig, splitConfig, withAgents } from "../src/split.js";

const DEFAULT_CONFIG = newConfig({ agents: "here" });
const PERSON = `person = ${JSON.stringify(userInfo().username)}`;

/** What somebody has made of it: comments of their own, settings over several lines, some of each side in turns. */
const WRITTEN = `# The orchestrator of our workshop
port = 4711 # not the usual one

# People come in by these.
publicUrls = [
  "https://one.example", # the old one
  "https://two.example",
]
# Slow disk
maxParallel = 3
defaultAgent = "careful"
person = "ann"

# Ask Kim before you change anything below.

[agents.careful]
command = "claude"
args = ["--one", """
two
three"""]
# Kim's
[agents.quick]
command = "codex"

[plugin.website]
where = "here" # [not a table]
`;

describe("the settings of a server that moves", () => {
  it("part into what goes with it and what stays with the agents, each with the comments right above it", () => {
    const { server, machine } = splitConfig(WRITTEN);
    expect(server).toBe(`# The orchestrator of our workshop
runner = false
port = 4711 # not the usual one

# People come in by these.
publicUrls = [
  "https://one.example", # the old one
  "https://two.example",
]
person = "ann"

# Ask Kim before you change anything below.

[plugin.website]
where = "here" # [not a table]
`);
    expect(machine).toBe(`# Slow disk
maxParallel = 3
defaultAgent = "careful"

# Ask Kim before you change anything below.

[agents.careful]
command = "claude"
args = ["--one", """
two
three"""]
# Kim's
[agents.quick]
command = "codex"
`);
  });

  it("are the same again when the two come together", () => {
    for (const text of [DEFAULT_CONFIG, WRITTEN, newConfig({ agents: "here", url: "https://one.example", user: "worker" })]) {
      const { server, machine } = splitConfig(text);
      const joined = joinConfig(server, machine!);
      const before = readConfigText(text);
      expect(readConfigText(joined)).toEqual({ ...before, person: before.person ?? userInfo().username });
      // From then on it goes there and back without a change.
      const again = splitConfig(joined);
      expect(joinConfig(again.server, again.machine!)).toBe(joined);
    }
    const { server, machine } = splitConfig(DEFAULT_CONFIG);
    expect(joinConfig(server, machine!).split("\n").filter((line) => !DEFAULT_CONFIG.includes(line))).toEqual([expect.stringContaining(PERSON)]);
  });

  it("have the room that has to stay on a disk on both sides, and together the one that somebody has decided on the machine", () => {
    const { server, machine } = splitConfig("# Small disk\nminFreeGb = 1 # for now\nport = 1\nmaxParallel = 3\n");
    expect(machine).toBe("# Small disk\nminFreeGb = 1 # for now\nmaxParallel = 3\n");
    expect(joinConfig(server, machine!)).toContain("# Small disk\nminFreeGb = 1 # for now\n");
    const room = (there: string, here?: string) => readConfigText(joinConfig(`runner = false\n${there}`, here)).minFreeGb;
    expect([room("minFreeGb = 1"), room("minFreeGb = 1", "minFreeGb = 2"), room("minFreeGb = 1", "minFreeGb = 5"), room("", "minFreeGb = 5"), room("port = 1", "maxParallel = 3")]).toEqual([1, 1, 5, 5, 2]);
  });

  it("have the days that files are kept on both sides, and together those of the server, which are also for attachments", () => {
    const { server, machine } = splitConfig("keepFilesDays = 90\nport = 1\nmaxParallel = 3\n");
    expect([server, machine]).toEqual([expect.stringContaining("keepFilesDays = 90"), "keepFilesDays = 90\nmaxParallel = 3\n"]);
    const days = (there: string, here: string) => readConfigText(joinConfig(`runner = false\n${there}`, here)).keepFilesDays;
    expect([days("keepFilesDays = 90", "keepFilesDays = 0"), days("keepFilesDays = 0", "keepFilesDays = 7"), days("", "keepFilesDays = 7"), days("keepFilesDays = 90", "")]).toEqual([90, null, null, 90]);
  });

  it("say who the operator is, because that is somebody else's name on another machine", () => {
    expect(parse(splitConfig("port = 1\n").server)).toEqual({ port: 1, runner: false, person: userInfo().username });
    expect(parse(splitConfig('person = "ann"\n').server)).toEqual({ runner: false, person: "ann" });
  });

  it("of a server without agents all go with it", () => {
    const { server, machine } = splitConfig(newConfig({ agents: "elsewhere" }));
    expect(machine).toBeNull();
    expect(readConfigText(server).runner).toBe(false);
    expect(splitConfig("# one\nrunner = true # two\nport = 1\n").server).toBe(`# one\n${PERSON}\nrunner = false # two\nport = 1\n`);
  });

  it("are left alone if they are written in a way that cannot be taken apart", () => {
    expect(() => splitConfig('agents.one.command = "claude"\nagents = 3\n')).toThrow();
    // A table within another one that belongs to the other side cannot be; a key with dots can.
    expect(parse(splitConfig('agents.one.command = "claude"\nplugin.website.where = "here"\n').machine!)).toEqual({ agents: { one: { command: "claude" } } });
  });
});

describe("a server that gets agents of its own", () => {
  it("has those tjorch knows, and what it said itself stays", () => {
    const text = newConfig({ agents: "elsewhere", url: "https://one.example" });
    const all = withAgents(text);
    expect(readConfigText(all)).toEqual(readConfigText(newConfig({ agents: "here", url: "https://one.example" })));
    expect(readConfigText(withAgents(text, "worker")).agents.claude).toMatchObject({ user: "worker" });
    expect(all).toContain("# runner = false");
  });

  it("has those its configuration names already", () => {
    const text = 'runner = false # for now\nport = 1\n\n[agents.mine]\ncommand = "claude"\n';
    expect(withAgents(text)).toBe('# runner = false # for now\nport = 1\n\n[agents.mine]\ncommand = "claude"\n');
  });
});

it("a machine's own configuration is read as before", () => expect(readMachineConfigText(DEFAULT_MACHINE_CONFIG).agents).toHaveProperty("claude"));
