import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { TjorchClient, TjorchError } from "@tjorch/client";
import { doorOf, isServerHome } from "@tjorch/runner";
import { dataDir } from "./config.js";
import { loginFile, out, readOptions, savedLogin, UsageError } from "./context.js";

const ASK_AGAIN_MS = 2000;

/** `tjorch login`: a person lets this command line in, in a browser where they are logged in. The token never leaves this machine but to the server it is for. */
export async function loginCommand(args: string[]): Promise<number> {
  const { positionals, values } = readOptions("tjorch", "login", args, { name: { type: "string" } }, { login: [1, "name"] });
  if (!positionals[0]) throw new UsageError("`tjorch login` needs the address of the server, such as https://tjorch.example.com");
  const dir = dataDir();
  if (isServerHome(dir)) throw new UsageError(`${dir} belongs to a server, and commands are for that one; for another server, name a directory of its own with TJORCH_HOME`);
  const url = addressOf(positionals[0]);
  const before = savedLogin();
  if (before && before.url !== url) throw new UsageError(`this command line is logged in at ${before.url}; \`tjorch logout\` ends that`);
  if (before) {
    const { you } = await new TjorchClient(before).login();
    if (you) return out(`logged in at ${url} as ${you.id} already`), 0;
  }

  const token = randomBytes(32).toString("base64url");
  const api = new TjorchClient({ url, token });
  const { code, page, minutes } = await api.askForLogin(values.name ?? hostname(), createHash("sha256").update(token).digest("hex"));
  out(`Open ${page} in a browser where you are logged in, and type this code there: ${code}\nIt is good for ${minutes} minutes. Waiting …`);
  const until = Date.now() + minutes * 60_000;
  let you = null;
  while (!you) {
    if (Date.now() > until) throw new UsageError("nobody has typed the code; nothing has been changed");
    await new Promise((r) => setTimeout(r, ASK_AGAIN_MS));
    you = await api.login().then(({ you }) => you, (err: unknown) => {
      // The server may be starting anew, or the way to it is gone for a moment.
      if (err instanceof TjorchError && (err.status === 0 || err.status >= 500)) return null;
      throw err;
    });
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(loginFile(), JSON.stringify({ url, token }) + "\n", { mode: 0o600 });
  const ends = (await api.logins()).logins.find(({ current }) => current)?.endsAt;
  out(`logged in at ${url} as ${you.id}${ends ? `, until ${ends.slice(0, 10)} at the latest` : ""}; \`tjorch logout\` ends it.`);
  out("Whatever runs as your user on this machine can use this login too, an agent as well.");
  return 0;
}

/** `tjorch logout`. A login that has ended already is forgotten here all the same. */
export async function logoutCommand(args: string[]): Promise<number> {
  readOptions("tjorch", "logout", args, {}, { logout: [0] });
  const login = savedLogin();
  if (!login) throw new UsageError("this command line is not logged in anywhere");
  await new TjorchClient(login).logOut().catch((err: unknown) => {
    if (!(err instanceof TjorchError && err.code === "unauthorized")) throw err;
  });
  rmSync(loginFile());
  out(`logged out at ${login.url}`);
  return 0;
}

function addressOf(address: string): string {
  try {
    return doorOf(address).origin;
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}
