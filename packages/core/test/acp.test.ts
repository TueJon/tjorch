// The Agent Client Protocol: tjorch talks to an agent instead of giving it one text.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine, acpAdapter, opensTerminal, openDb, readEntries, runTurn, type AgentConfig } from "../src/index.js";
import { jo } from "./helpers.js";

/** An agent that speaks the protocol, does what `ACT` says and writes down what it was told. */
const AGENT = `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const act = JSON.parse(process.env.ACT);
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const update = (sessionId, u) => say({ method: "session/update", params: { sessionId, update: u } });
const configOptions = [{ id: "m", category: "model", type: "select", currentValue: "big", options: [{ name: "All", options: [{ value: "big", name: "Big" }, { value: "small", name: "Small" }] }] }];
let asked;
const handle = (m) => {
  appendFileSync(process.env.HEARD, JSON.stringify(m) + "\\n");
  const answer = (result) => say({ id: m.id, result });
  switch (m.method) {
    case "initialize": return answer({ protocolVersion: act.version ?? 1, agentCapabilities: act.capabilities ?? { loadSession: true, sessionCapabilities: { resume: {} } } });
    case "session/new": return act.auth ? say({ id: m.id, error: { code: -32000, message: "Authentication required" } }) : answer({ sessionId: "s-1", configOptions: act.noModels ? undefined : configOptions });
    case "session/load": update("s-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "said long ago" } }); return answer({});
    case "session/resume": case "session/set_config_option": return answer({ configOptions });
    case "session/prompt":
      if (act.leave) process.exit(0);
      for (const text of ["I will ", "look."]) update("s-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      update("s-1", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });
      update("s-1", { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", kind: "execute", status: "pending", rawInput: { command: "ls" } });
      say({ id: 900, method: "fs/read_text_file", params: { path: "/etc/passwd" } });
      say({ id: 901, method: "session/request_permission", params: { sessionId: "s-1", toolCall: { toolCallId: "t1" }, options: [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
      asked = m.id;
  }
  if (m.id === 901) {
    const allowed = m.result.outcome.optionId === "once";
    update("s-1", { sessionUpdate: "tool_call_update", toolCallId: "t1", title: null, status: allowed ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: allowed ? "a.txt" : "refused" } }] });
    if (allowed) update("s-1", { sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit", kind: "edit", status: "completed", content: [{ type: "diff", path: "/w/a.txt", oldText: "a", newText: "b" }] });
    update("s-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    update("s-1", { sessionUpdate: "usage_update", used: 5300, size: 200000 });
    say({ id: asked, result: { stopReason: act.stopReason ?? "end_turn", usage: { inputTokens: 10, cachedReadTokens: 90, outputTokens: 5, thoughtTokens: 2 } } });
  }
};
let rest = "";
process.stdin.on("data", (d) => { const lines = (rest + d).split("\\n"); rest = lines.pop(); lines.forEach((l) => handle(JSON.parse(l))); });
process.stdin.on("end", () => act.stays || process.exit(0));
if (act.stays) setInterval(() => {}, 1000);
`;

const dir = mkdtempSync(join(tmpdir(), "tjorch-acp-"));
writeFileSync(join(dir, "agent.cjs"), AGENT, { mode: 0o755 });
let runs = 0;

async function run(act: object = {}, { resume = null, model, ...config }: Partial<AgentConfig> & { resume?: string | null } = {}) {
  const engine = new Engine(openDb(":memory:"));
  const task = engine.createTask({ goal: "g", context: { ref: dir }, agent: "a" }, jo);
  const claim = engine.claim(task.id, { adapter: "acp", account: "acc", cwd: dir })!;
  const heard = join(dir, `heard-${++runs}`);
  const env = { PATH: process.env.PATH!, ACT: JSON.stringify(act), HEARD: heard };
  const agent: AgentConfig = { adapter: "acp", command: join(dir, "agent.cjs"), ...config };
  const parser = acpAdapter.parser({ resume, env, config: agent, brief: "THE BRIEF", model: model ?? null, cwd: dir });
  await runTurn(engine, claim, { command: agent.command, ...acpAdapter.headless(agent, { brief: "", resume, model: null }), cwd: dir, env, parser, limits: agent }, { outputFile: join(dir, "turns", `${runs}.jsonl`), killGraceMs: 200 }).done;
  const messages = readFileSync(heard, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const entries = readEntries(dir, runs).map(({ seq: _, at: __, ...entry }) => entry);
  return { turn: engine.getTurn(claim.turn.id), entries, parser, messages, methods: messages.flatMap((m) => m.method ?? []) };
}

describe("an agent that speaks the Agent Client Protocol", () => {
  it("gets the brief as one prompt and reports text, tools, files and tokens", async () => {
    const { turn, entries, messages, methods, parser } = await run({}, { permissions: "allow" });
    expect(turn).toMatchObject({ exit: "ok", diagnostic: null });
    expect(methods).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(messages[1].params).toEqual({ cwd: dir, mcpServers: [] });
    expect(messages[2].params).toEqual({ sessionId: "s-1", prompt: [{ type: "text", text: "THE BRIEF" }] });
    expect(messages.find((m) => m.id === 900).error.code).toBe(-32601); // it uses the machine itself
    const usage = { inputTokens: 100, cachedTokens: 90, outputTokens: 7, contextTokens: 5300 };
    expect(entries).toEqual([
      { type: "text", text: "I will look." },
      { type: "tool", name: "ls", input: { command: "ls" }, output: "a.txt", ok: true },
      { type: "patch", files: [{ path: "/w/a.txt", change: "edit" }] },
      { type: "text", text: "Done." },
      { type: "usage", usage },
    ]);
    expect(turn.usage).toEqual(usage);
    expect(parser.nativeId).toBe("s-1");
  });

  it("may do only what the configuration permits, and never gets a permission for good", async () => {
    const outcome = (messages: Array<{ id?: number; result?: unknown }>) => messages.find((m) => m.id === 901)!.result;
    expect(outcome((await run({}, { permissions: "allow" })).messages)).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    const refused = await run();
    expect(outcome(refused.messages)).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    expect(refused.entries).toContainEqual({ type: "error", text: 'not permitted: ls. `permissions = "allow"` in the agent\'s configuration permits it.' });
  });

  it("continues a session the way it can, without telling old news, and is not resumed when it cannot", async () => {
    expect((await run({}, { resume: "s-1" })).methods).toEqual(["initialize", "session/resume", "session/prompt"]);
    const loaded = await run({ capabilities: { loadSession: true } }, { resume: "s-1" });
    expect(loaded.methods).toEqual(["initialize", "session/load", "session/prompt"]);
    expect(JSON.stringify(loaded.entries)).not.toContain("long ago");
    expect((await run({ capabilities: {} })).parser.nativeId).toBeNull();
    expect((await run({ capabilities: {} }, { resume: "s-1" })).turn.diagnostic).toBe("this agent cannot continue a session");
  });

  it("is told the model, and refused one it does not offer", async () => {
    const { messages, methods } = await run({}, { model: "small" });
    expect(methods).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"]);
    expect(messages[2].params).toEqual({ sessionId: "s-1", configId: "m", value: "small" });
    expect((await run({}, { model: "tiny" })).turn.diagnostic).toBe('the agent does not offer the model "tiny", but big, small');
    expect((await run({ noModels: true }, { model: "small" })).turn.diagnostic).toContain("cannot be told over the protocol which model to use");
  });

  it("has failed when it is not logged in, stops early, leaves or speaks another version", async () => {
    const failed = async (act: object) => {
      const { exit, diagnostic } = (await run(act)).turn;
      return [exit, diagnostic];
    };
    expect(await failed({ auth: true })).toEqual(["failed", "the agent is not logged in (Authentication required); log in with its own program, `tjorch agents` says how"]);
    expect(await failed({ stopReason: "max_tokens" })).toEqual(["failed", "the agent stopped early: max_tokens"]);
    expect((await failed({ leave: true }))[1]).toContain("left in the middle of the conversation");
    expect((await failed({ version: 2 }))[1]).toContain("speaks version 2");
  });

  it("is shown out when it does not leave after the last answer, which is no failure", async () => {
    const began = Date.now();
    expect((await run({ stays: true })).turn).toMatchObject({ exit: "ok", failure: null });
    expect(Date.now() - began).toBeLessThan(5000);
  });

  it("has a terminal only where the configuration says how it opens a session", () => {
    const config = { adapter: "acp", command: "x", terminalArgs: ["--session", "{session}"] };
    expect(acpAdapter.terminal!(config, { nativeId: "s-1", model: null })).toEqual(["--session", "s-1"]);
    expect([opensTerminal(config), opensTerminal({ ...config, terminalArgs: ["--fast"] }), opensTerminal({ command: "x" })]).toEqual([true, false, false]);
  });

  it("cannot be started where nobody knows the place", () => {
    expect(() => acpAdapter.parser({ resume: null, env: {}, cwd: null })).toThrow(/has to be told where it works/);
  });
});
