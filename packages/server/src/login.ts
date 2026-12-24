import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { API_PREFIX, type ConfirmedDeviceResponse, type DeviceLoginResponse, type InvitationResponse, type InviteResponse, type LoggedInResponse, type LoginResponse, type LoginsResponse, type LogoutResponse, type PeopleResponse, type RemovedPersonResponse } from "@tjorch/client";
import { CommandError, newCode, readCode, untilStored, within } from "@tjorch/core";
import type { AllowedHosts } from "./hosts.js";
import type { Request, Router } from "./http.js";
import { cookieName, cookieOf, type Authentication } from "./identity.js";

/** How long somebody may take at the login service. */
const AWAY_MS = 10 * 60_000;
const PATIENCE_MS = 20_000;
/** How long the web UI can ask why a login service let nobody in. */
const REFUSED_SECONDS = 60;
/** How long the code a command line shows is good for. */
const CODE_MINUTES = 10;

/**
 * Logging in, signing out, and the people who may. All writes here are `external`: a receipt would store
 * the passwords and links they carry.
 */
export function loginRoutes(route: Router["add"], { authentication, allowed, log }: { authentication: Authentication; allowed: AllowedHosts; log: (message: string) => void }): void {
  const { people } = authentication;
  const anybody = { external: true, anybody: true, maxBody: 50_000 };
  const operator = { external: true, operator: true };
  const origin = (r: Request) => allowed.origin(r.req.headers.host)!;

  /** Encrypted where the page is, also if a proxy did not pass on under which name it was asked. */
  const cookie = (r: Request, what: string, value: string, seconds: number) =>
    r.res.appendHeader("set-cookie", `${cookieName(allowed, r.req.headers.host, what)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${`${origin(r)} ${r.req.headers.origin}`.includes("https:") ? "; Secure" : ""}`);
  /**
   * Logs this browser in, and the login it had before out. How long it lasts is for the server to say, not for the
   * cookie. An invitation, an old password or the way back from a login service works only once, so this does not fail after it.
   */
  const enter = async (r: Request, begin: () => string): Promise<LoggedInResponse> => {
    const token = await untilStored("a login could not be stored", () => {
      if (r.login) people.end(r.login);
      return begin();
    }, log);
    const { identity } = people.find(token)!;
    cookie(r, "login", token, 400 * 86_400);
    if (cookieOf(allowed, r.req, "refused")) cookie(r, "refused", "", 0);
    if (authentication.kind === "password") cookie(r, "known", people.mark(identity.id), 400 * 86_400);
    return { you: identity };
  };
  const provider = () => {
    if (!authentication.provider) throw new CommandError("invalid_state", problem() ?? "there is no login service to go to here");
    return authentication.provider;
  };
  const problem = () => (authentication.kind === null ? `the plugin "${authentication.active}", which is named as the login, is not running or provides none; the operator sees why with \`tjorch plugin list\`` : null);

  route("GET", "/login", (r): LoginResponse => ({
    login: authentication.active,
    kind: authentication.kind ?? "redirect",
    title: authentication.provider?.title ?? null,
    problem: problem(),
    refused: Buffer.from(cookieOf(allowed, r.req, "refused") ?? "", "base64url").toString() || null,
    you: r.identity,
  }), { anybody: true });

  // ---- with a password
  route("POST", "/login", async (r) => {
    const id = r.body.person.trim();
    await people.verify(id, r.body.password, people.marked(id, cookieOf(allowed, r.req, "known")));
    return enter(r, () => people.begin(id));
  }, anybody);
  route("POST", "/login/invitation", async (r): Promise<InvitationResponse> => {
    const { token, password } = r.body;
    const { id, name } = people.invited(token);
    if (password === undefined) return { person: id, name, you: null };
    await people.accept(token, password, r.body.name);
    return { person: id, name, ...(await enter(r, () => people.begin(id))) };
  }, anybody);
  route("POST", "/login/password", async (r): Promise<LoggedInResponse> => {
    await people.changePassword(r.by.id, r.body.old ?? "", r.body.new, r.login ?? "operator token");
    return r.login && people.deviceOf(r.login) === null ? enter(r, () => people.begin(r.by.id)) : { you: r.identity! };
  }, { external: true });

  // ---- at a login service, through a plugin
  /** Who is away at the login service. Lost with a restart; they start again. */
  const away = new Map<string, { browser: string; until: number; returnTo: string; callback: string; keep: unknown }>();
  /** Somebody who is not let in is back at the web UI, which says why in its own language. The browser keeps the reason, so that no link can put words there. */
  const refuse = (r: Request, err: unknown) => {
    const why = String(err instanceof Error ? err.message : err).replace(/\p{Cc}/gu, " ").slice(0, 500); // the address can say what it wants
    log(`login failed: ${why}`);
    cookie(r, "refused", Buffer.from(why).toString("base64url"), REFUSED_SECONDS);
    goTo(r.res, "/");
  };
  route("GET", "/login/start", async (r) => {
    // Only a place on this server: a link here must not be a way to send people elsewhere.
    const wanted = r.query.get("return") ?? "/";
    const returnTo = /^\/(?![/\\])[\x21-\x7e]*$/.test(wanted) ? wanted : "/";
    const [state, browser] = [randomBytes(24).toString("base64url"), randomBytes(24).toString("base64url")];
    const callback = `${origin(r)}${API_PREFIX}/login/callback`;
    try {
      const { redirect, keep } = await within(provider().start({ callback, state }), PATIENCE_MS, "the login");
      for (const [key, { until }] of away) if (until < Date.now() || away.size >= 1000) away.delete(key);
      away.set(state, { browser, until: Date.now() + AWAY_MS, returnTo, callback, keep });
      cookie(r, "start", browser, AWAY_MS / 1000);
      goTo(r.res, redirect);
    } catch (err) {
      refuse(r, err);
    }
  }, { anybody: true });
  route("GET", "/login/callback", async (r) => {
    const state = r.query.get("state") ?? "";
    const began = away.get(state);
    away.delete(state); // once
    if (!began && r.identity) return goTo(r.res, "/"); // somebody who is in has gone back to here
    try {
      // Or somebody could be made to log in as somebody else, by a link.
      if (!began || began.until < Date.now() || began.browser !== cookieOf(allowed, r.req, "start")) throw new Error("this login was not started in this browser, or it took too long");
      const url = new URL(r.req.url!, began.callback);
      const who = await within(provider().finish({ url, callback: began.callback, state, keep: began.keep }), PATIENCE_MS, "the login");
      await enter(r, () => people.welcome(who));
      cookie(r, "start", "", 0);
      goTo(r.res, began.returnTo);
    } catch (err) {
      refuse(r, err);
    }
  }, { anybody: true });
  route("POST", "/login/notify", async (r) => {
    const { notify } = provider();
    if (!notify) throw new CommandError("not_found", "this login takes no notes");
    const over = await within(notify.call(provider(), { headers: r.req.headers, body: r.text }), PATIENCE_MS, "the login").catch((err: Error) => {
      throw new CommandError("invalid_input", err.message);
    });
    await untilStored("the end of a login could not be stored", () => ("session" in over ? people.endSession(over.session) : people.endAll(over.person)), log);
    return { ok: true };
  }, { webhook: true, maxBody: 50_000 });

  // ---- a command line
  /** Which of them want to be let in, by the code they show. Lost with a restart; they ask again. */
  const asking = new Map<string, { token: string; device: string; until: number }>();
  const noCommandLines = () => {
    if (authentication.kind === "request") throw new CommandError("invalid_state", `the login "${authentication.active}" is in front of this server and has to see every request, so a command line cannot be logged in here`);
    const wrong = problem();
    if (wrong) throw new CommandError("invalid_state", wrong);
  };
  route("POST", "/login/device", (r): DeviceLoginResponse => {
    noCommandLines();
    const { token, name: device } = r.body;
    if (!/^[0-9a-f]{64}$/.test(token)) throw new CommandError("invalid_input", "token must be the SHA-256 of the token, in hex; keep the token itself");
    if (!device.trim()) throw new CommandError("invalid_input", "name must say what the machine is called");
    // Whoever asks once more has not seen the first answer.
    for (const [code, other] of asking) if (other.until < Date.now() || other.token === token || asking.size >= 1000) asking.delete(code);
    const code = newCode(8);
    asking.set(code, { token, device: device.trim(), until: Date.now() + CODE_MINUTES * 60_000 });
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, page: `${allowed.best(r.req.headers.host)}/#/logins`, minutes: CODE_MINUTES };
  }, anybody);
  route("POST", "/login/device/confirm", async (r): Promise<ConfirmedDeviceResponse> => {
    noCommandLines();
    if (r.by.kind !== "person") throw new CommandError("forbidden", "only a person can let a command line in");
    const code = readCode(r.body.code);
    const found = asking.get(code);
    if (!found || found.until < Date.now()) throw new CommandError("not_found", "no command line has this code: there is a mistake in it, it has been used, or it is older than ten minutes");
    await untilStored("a login could not be stored", () => people.admit(r.by.id, r.login, found), log);
    asking.delete(code);
    return { device: found.device, logins: people.logins(r.by.id, r.login) };
  }, { external: true });
  route("GET", "/logins", (r): LoginsResponse => ({ logins: people.logins(r.by.id, r.login) }));
  route("POST", "/logins/end", async (r): Promise<LoginsResponse> => {
    await untilStored("the end of a login could not be stored", () => people.endOne(r.by.id, r.body.login), log);
    return { logins: people.logins(r.by.id, r.login) };
  }, { external: true });

  route("POST", "/logout", async (r): Promise<LogoutResponse> => {
    const browser = !r.login || people.deviceOf(r.login) === null;
    const keep = await untilStored("the end of a login could not be stored", () => people.signOut(r.by.id, r.login, r.body.everywhere === true), log);
    cookie(r, "login", "", 0);
    if (!r.login || !browser || !authentication.provider?.end) return { redirect: null };
    // Here it is over already, whatever the login service says.
    const left = await within(authentication.provider.end({ person: r.by.id, keep, returnTo: `${origin(r)}/` }), PATIENCE_MS, "the login").catch((err: Error) => (log(`signing out at the login service failed: ${err.message}`), null));
    return { redirect: left?.redirect ?? null };
  }, { external: true });

  // ---- people
  route("GET", "/people", (): PeopleResponse => ({ people: people.list() }));
  route("POST", "/people/invite", (r): InviteResponse => {
    const { person, token } = people.invite(r.body, r.by);
    return { person, link: `${allowed.best(r.req.headers.host)}/#invitation=${token}` };
  }, operator);
  route("POST", "/people/name", (r): PeopleResponse => {
    if (r.by.kind !== "person") throw new CommandError("forbidden", "only people have a name to change");
    return { people: people.rename(r.by.id, r.body.name) };
  });
  route("POST", "/people/remove", (r): RemovedPersonResponse => ({ stopped: people.remove(r.body.id, r.by), people: people.list() }), operator);
}

function goTo(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, "cache-control": "no-store" });
  res.end();
}
