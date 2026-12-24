// The image of contrib/ and what is typed in its container, where nobody can be asked anything. It is built from this
// checkout, which takes Docker, its network and some minutes, so it has to be asked for: TJORCH_DOCKER=1.
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Report } from "../src/report.js";

const MINUTES = 10 * 60_000;
const project = `tjorch-test-${process.pid}`;

/** What `docker compose` does with the example, but without a network: the one of this machine may have a server already. */
function compose(...args: string[]): Promise<{ code: number; text: string }> {
  const apart = join(mkdtempSync(join(tmpdir(), "tjorch-image-")), "apart.yaml");
  writeFileSync(apart, "services: { tjorch: { network_mode: none } }\n");
  const all = ["compose", "-p", project, "-f", join(import.meta.dirname, "../../../contrib/compose.yaml"), "-f", apart, ...args];
  return new Promise((resolve) => execFile("docker", all, { maxBuffer: 1 << 26 }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, text: stdout || stderr })));
}

const inside = (...command: string[]) => compose("exec", "-T", "tjorch", ...command);
const report = async (...args: string[]) => {
  const { code, text } = await inside("tjorch", ...args, "--json");
  return { code, ...(JSON.parse(text) as Report) };
};

describe.skipIf(!process.env.TJORCH_DOCKER)("the image", () => {
  beforeAll(async () => expect(await compose("up", "--build", "--wait", "--quiet-pull")).toMatchObject({ code: 0 }), MINUTES);
  afterAll(() => compose("down", "--volumes", "--rmi", "local"), MINUTES);

  it("is set up in its container without a terminal, only by `--json`, and keeps what it knows in its volume", { timeout: MINUTES }, async () => {
    const pair = { on: "the machine with the agents", run: expect.stringMatching(/^tjorch runner pair http:\/\/127\.0\.0\.1:4580 [\w-]+$/) };
    expect(await report("setup")).toMatchObject({ code: 0, ok: true, layout: "server", done: [], problems: [], next: [pair, { run: "tjorch open" }] });

    const address = "https://tjorch.example.org";
    const changed = await report("setup", "--url", address);
    expect(changed).toMatchObject({ code: 0, ok: true, done: [expect.stringContaining(address)], next: [{ run: "tjorch stop" }] });

    // Docker starts it again, as compose.yaml says.
    const running = async () => (await inside("tjorch", "status")).text.match(/running since \S+/)?.[0];
    const before = await running();
    expect(await inside("tjorch", "stop")).toMatchObject({ code: expect.any(Number) });
    await vi.waitFor(async () => expect([undefined, before]).not.toContain(await running()), { timeout: 60_000, interval: 500 });
    expect((await report("setup")).next[0]!.run).toContain(`tjorch runner pair ${address} `);

    // A new container, as after an update.
    expect(await compose("up", "--force-recreate", "--wait")).toMatchObject({ code: 0 });
    expect(await report("setup")).toMatchObject({ ok: true, done: [], next: [{ run: expect.stringContaining(address) }, {}] });
  });

  it("moves a server out of its container and into one, while it is stopped", { timeout: MINUTES }, async () => {
    const once = (...command: string[]) => compose("run", "--rm", "-T", "tjorch", ...command);
    const space = async () => (await inside("tjorch", "person", "list")).text;
    expect((await inside("tjorch", "person", "invite", "sam")).text).toContain("/#");
    const before = await space();
    expect(await compose("stop")).toMatchObject({ code: 0 });
    expect((await once("tjorch", "server", "export", "moves")).text).toContain("wrote /home/node/moves");
    expect((await once("tjorch", "serve")).text).toContain("moved to another machine");
    expect((await once("tjorch", "server", "import", "moves")).text).toContain("the server is in /home/node/.tjorch now");
    expect(await compose("up", "--wait")).toMatchObject({ code: 0 });
    expect(await space()).toBe(before);
  });

  it("has nothing for agents in it, and says so when they are to work there", { timeout: MINUTES }, async () => {
    expect(await report("setup", "--agents", "here")).toMatchObject({ code: 1, ok: false, done: [], problems: [{ about: "agentdock", stops: true, text: expect.stringContaining("needs Python") }, { about: "agent claude" }, { about: "agent codex" }] });
    expect((await inside("sh", "-c", "for name in git python3 make g++; do command -v $name; done; find / -name 'node-pty*' -not -path '/proc/*' 2>/dev/null; id -un")).text).toBe("node\n");
  });
});
