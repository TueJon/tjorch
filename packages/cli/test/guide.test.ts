import { spawn } from "node:child_process";
import { readdirSync, readFileSync, symlinkSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { account, agents, bin, ends } from "./account.js";

const GUIDE = join(import.meta.dirname, "../../../docs/setup.md");

/** The address in the guide. */
const ADDRESS = "https://tjorch.example.com";
/** The codes in the guide, in the order in which servers make them. */
const CODES = ["7Q4M-K9TD-2XWB-HN5R-C3VE", "N8ZE-4RWJ-V6CB-Y3TA-K7PM", "D3HX-9PFM-5KQE-R2VN-8GWT", "W6TC-3KVX-Q9BE-7NMA-H2RY"];

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** What makes a machine of the test the one in the guide: its name, its user, a port that is free, and somebody at the terminal when there is something to answer. */
const machine = (name: string, port: number) => `import net from "node:net";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const { listen } = net.Server.prototype;
net.Server.prototype.listen = function (port, ...more) { return listen.call(this, port === 4580 ? ${port} : port, ...more); };
const { userInfo } = os;
os.userInfo = (...options) => ({ ...userInfo(...options), username: "jo" });
os.hostname = () => "${name}";
syncBuiltinESMExports();
if (process.env.SOMEBODY_ANSWERS) process.stdin.isTTY = true;
`;

/** The machines of one layout, each made when something is typed there for the first time. */
function machines(codes: string[]) {
  const made = new Map<string, Promise<{ port: number; env: NodeJS.ProcessEnv; home: string }>>();
  const at = (name: string) => {
    if (!made.has(name)) {
      made.set(name, freePort().then((port) => {
        const path = agents();
        symlinkSync(bin, join(path, "tjorch"));
        return { port, ...account({ path: [path], first: machine(name, port) }) };
      }));
    }
    return made.get(name)!;
  };

  return async (name: string, command: string, expected: string): Promise<string> => {
    const { port, env, home } = await at(name);
    const server = made.has("host") ? `http://localhost:${(await at("host")).port}` : `http://localhost:${port}`;
    const [, file, to] = /^scp (\S+) (\w+):$/.exec(command) ?? [];
    const typed = to ? `cp ${file} ${(await at(to)).home}` : CODES.reduce((text, code, i) => text.replace(code, codes[i] ?? code), command.replaceAll(ADDRESS, server));
    const answer = /\[y\/N\] (\w+)$/m.exec(expected)?.[1];
    const goesOn = command === "tjorch serve";

    const child = spawn("/bin/sh", ["-c", goesOn ? `exec ${typed} 2>&1` : `{ ${typed}; } 2>&1`], { cwd: home, env: { ...env, ...(answer && { SOMEBODY_ANSWERS: "yes" }) } });
    child.stdin.end(answer && `${answer}\n`);
    let text = "";
    const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
    await new Promise<void>((resolve) => {
      child.stdout.setEncoding("utf8").on("data", (more) => {
        text += more;
        if (goesOn && /web UI.*\n/.test(text)) resolve();
      });
      void ended.then(resolve);
    });
    if (goesOn) {
      ends.push(() => (child.kill("SIGTERM"), ended));
      text = text.replace(/(web UI.*\n)[^]*/, "$1"); // what it says later, about the fake agents for one, may already be there
    }

    if (answer) text = text.replace("[y/N] ", `$&${answer}\n`);
    for (const [code] of text.matchAll(/\b(?:[A-Z2-9]{4}-){4}[A-Z2-9]{4}\b/g)) if (!codes.includes(code)) codes.push(code);
    expect(codes.length).toBeLessThanOrEqual(CODES.length);
    codes.forEach((code, i) => (text = text.replaceAll(code, CODES[i]!)));
    return text
      .replaceAll(home, "/home/jo")
      .replaceAll(server, ADDRESS)
      .replaceAll(`127.0.0.1:${port}`, "127.0.0.1:4580")
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "2027-01-04T10:12:00.000Z")
      .replace(/(#\w+=)[\w-]+/g, "$1…");
  };
}

it("docs/setup.md shows what its commands print, typed in that order", { timeout: 120_000 }, async () => {
  const codes: string[] = [];
  let type = machines(codes);
  let text = "";
  for (const section of readFileSync(GUIDE, "utf8").split(/^(?=## )/m)) {
    // Layout 4 says that it goes on where layout 3 has ended.
    if (!section.startsWith("## Layout 4")) type = machines(codes);
    for (const part of section.split(/^(```console\n[^]*?^```$)/m)) {
      if (!part.startsWith("```console\n")) text += part;
      else {
        text += "```console\n";
        for (const [, prompt, command, printed] of part.matchAll(/^(\w*)\$ (.*)\n((?:(?!\w*\$ |```).*\n)*)/gm)) text += `${prompt}$ ${command}\n${await type(prompt!, command!, printed!)}`;
        text += "```";
      }
    }
  }
  await expect(text).toMatchFileSnapshot(GUIDE);
});

it("docs/setup.md explains problems by the words in which they are told", () => {
  const sources = ["cli", "client", "core", "runner", "server"].flatMap((name) => {
    const src = join(import.meta.dirname, "../..", name, "src");
    return readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts")).map((file) => readFileSync(join(src, file), "utf8").replaceAll("\\`", "`"));
  });
  const told = [...readFileSync(GUIDE, "utf8").matchAll(/^\| "(.+?)" \|/gm)].flatMap(([, words]) => words!.split("…").map((part) => part.trim()).filter(Boolean));
  expect(told.length).toBeGreaterThan(15);
  expect(told.filter((words) => !sources.some((source) => source.includes(words)))).toEqual([]);
});
