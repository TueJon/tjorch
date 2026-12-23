// A browser for the tests of the web UI, driven by what Chromium understands itself; no package is needed for it.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { WebSocket } from "ws";

/** `$TJORCH_TEST_BROWSER`, or a Chromium on the PATH. */
export const chromium =
  process.env.TJORCH_TEST_BROWSER ??
  (process.env.PATH ?? "").split(delimiter).flatMap((folder) => ["google-chrome", "chromium", "chromium-browser", "chrome"].map((name) => join(folder, name))).find((file) => existsSync(file));

export interface Browser {
  /** Runs a script in the page and returns what comes out of it. */
  run<T>(script: string): Promise<T>;
  open(url: string): Promise<void>;
  size(width: number, height: number): Promise<void>;
  /** Types into whatever has the focus. */
  type(text: string): Promise<void>;
  key(key: string): Promise<void>;
  close(): Promise<void>;
}

export async function browse(): Promise<Browser> {
  const profile = mkdtempSync(join(tmpdir(), "tjorch-browser-"));
  const child: ChildProcess = spawn(chromium!, ["--headless", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const endpoint = await new Promise<string>((resolve, reject) => {
    let said = "";
    child.stderr!.on("data", (data: Buffer) => {
      const at = /DevTools listening on (\S+)/.exec((said += data));
      if (at) resolve(at[1]!);
    });
    child.once("error", reject).once("exit", () => reject(new Error(`the browser ended: ${said}`)));
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolve) => socket.once("open", resolve));
  const calls = new Map<number, { resolve(result: never): void; reject(err: Error): void }>();
  socket.on("message", (data: Buffer) => {
    const { id, result, error } = JSON.parse(data.toString()) as { id?: number; result: never; error?: { message: string } };
    if (id === undefined) return;
    if (error) calls.get(id)!.reject(new Error(error.message));
    else calls.get(id)!.resolve(result);
    calls.delete(id);
  });
  let last = 0;
  let sessionId: string | undefined;
  const call = <T>(method: string, params: object = {}) =>
    new Promise<T>((resolve, reject) => {
      calls.set(++last, { resolve, reject });
      socket.send(JSON.stringify({ id: last, method, params, sessionId }));
    });
  const { targetId } = await call<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }));
  return {
    async run<T>(expression: string) {
      const { result, exceptionDetails } = await call<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string } } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "the script failed");
      return result.value;
    },
    async open(url) {
      await call("Page.navigate", { url });
    },
    async size(width, height) {
      await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
    },
    async type(text) {
      await call("Input.insertText", { text });
    },
    async key(key) {
      const event = { key, code: key, windowsVirtualKeyCode: { Enter: 13, Tab: 9 }[key], text: key === "Enter" ? "\r" : undefined };
      await call("Input.dispatchKeyEvent", { type: "keyDown", ...event });
      await call("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    },
    async close() {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await gone;
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
