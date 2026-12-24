import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `systemctl` and `launchctl` as far as tjorch needs them. They read the file of the service as the real ones do, start
 * what it says with nothing but the environment it names, and end it with SIGTERM.
 */
const SCRIPT = `#!${process.execPath}
const { spawn } = require("node:child_process");
const { appendFileSync, existsSync, readFileSync, rmSync } = require("node:fs");
const name = require("node:path").basename(__filename);
const args = process.argv.slice(2).filter((arg) => arg !== "--user");
const at = (file) => __dirname + "/" + file;
const read = (file) => (existsSync(at(file)) ? readFileSync(at(file), "utf8").trim() : "");
const until = (true_) => { while (!true_()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); };
const fail = (text, code = 1) => { console.error(text); process.exit(code); };
const runs = () => read("pid") !== "" && read("code") === "";

function start({ command, env }) {
  for (const file of ["pid", "code"]) rmSync(at(file), { force: true });
  const all = '"$@" >> "$0/log" 2>&1 & echo $! > "$0/pid"; wait $!; echo $? > "$0/code"';
  spawn("/bin/sh", ["-c", all, __dirname, ...command], { detached: true, stdio: "ignore", env: { HOME: process.env.HOME, USER: process.env.USER, ...(existsSync(at("preload.mjs")) && { NODE_OPTIONS: "--import=" + at("preload.mjs") }), ...env } }).unref();
  until(() => read("pid"));
}
function end() {
  if (!runs()) return;
  process.kill(Number(read("pid")), "SIGTERM");
  until(() => read("code"));
}

appendFileSync(at("asked"), [name, ...args].join(" ") + "\\n");
({
  systemctl([verb, ...rest]) {
    const unit = () => {
      const text = readFileSync(process.env.HOME + "/.config/systemd/user/" + rest.at(-1), "utf8");
      const words = (line) => [...line.matchAll(/"((?:[^"\\\\]|\\\\.)*)"|(\\S+)/g)].map(([, quoted, word]) => (quoted ?? word).replace(/\\\\(.)/g, "$1").replaceAll("%%", "%"));
      const all = (key) => [...text.matchAll(new RegExp("^" + key + "=(.*)$", "gm"))].flatMap(([, line]) => words(line));
      return { command: all("ExecStart").map((word) => word.replaceAll("$$", "$")), env: Object.fromEntries(all("Environment").map((one) => [one.slice(0, one.indexOf("=")), one.slice(one.indexOf("=") + 1)])) };
    };
    if (verb === "enable") runs() || start(unit());
    else if (verb === "restart") end(), start(unit());
    else if (verb === "disable") end();
    else if (verb === "show") console.log(runs() ? "ActiveState=active\\nResult=success" : Number(read("code")) ? "ActiveState=activating\\nResult=exit-code" : "ActiveState=inactive\\nResult=success");
    else if (verb !== "daemon-reload") fail("Unknown command verb " + verb);
  },
  launchctl([verb, target, file]) {
    if (verb === "bootstrap") {
      if (read("known")) fail("Bootstrap failed: 5: Input/output error", 5);
      const plain = (text) => text.replaceAll("&lt;", "<").replaceAll("&amp;", "&");
      const strings = (text) => [...text.matchAll(/<string>(.*?)<\\/string>/g)].map(([, value]) => plain(value));
      const text = readFileSync(file, "utf8");
      const [, vars] = /<key>EnvironmentVariables<\\/key>\\s*<dict>(.*?)<\\/dict>/s.exec(text);
      appendFileSync(at("known"), "yes");
      start({ command: strings(/<key>ProgramArguments<\\/key><array>(.*?)<\\/array>/s.exec(text)[1]), env: Object.fromEntries([...vars.matchAll(/<key>(.*?)<\\/key><string>(.*?)<\\/string>/g)].map(([, key, value]) => [key, plain(value)])) });
    } else if (!read("known")) fail("Could not find service", 113);
    else if (verb === "bootout") end(), rmSync(at("known"));
    else if (verb === "print") console.log(target + " = {\\n\\tstate = " + (runs() ? "running" : "not running\\n\\tlast exit code = " + read("code")) + "\\n}");
    else fail("Unrecognized subcommand: " + verb);
  },
  journalctl: () => process.stdout.write(existsSync(at("log")) ? readFileSync(at("log"), "utf8") : ""),
  loginctl: () => console.log("Linger=" + (read("linger") || "no")),
})[name](args);
`;

/** A manager of services for a home directory, with nothing in it. `bin` goes to the front of the PATH; `preload` is a module each service loads first. */
export function managerIn(home: string): { bin: string; asked: () => string[]; log: () => string; linger: () => void; preload: (module: string) => void } {
  const bin = join(home, "manager");
  mkdirSync(bin);
  for (const name of ["systemctl", "launchctl", "journalctl", "loginctl"]) writeFileSync(join(bin, name), SCRIPT, { mode: 0o755 });
  const read = (file: string) => readFileSync(join(bin, file), "utf8");
  return { bin, asked: () => read("asked").trim().split("\n"), log: () => read("log"), linger: () => writeFileSync(join(bin, "linger"), "yes"), preload: (module) => writeFileSync(join(bin, "preload.mjs"), module) };
}
