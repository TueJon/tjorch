import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { API_PREFIX, type InvitationResponse, type InviteResponse, type LoggedInResponse, type LoginResponse, type LogoutResponse, type PeopleResponse, type RemovedPersonResponse } from "@tjorch/client";
import { CommandError, untilStored, within } from "@tjorch/core";
import type { AllowedHosts } from "./hosts.js";
import type { Request, Router } from "./http.js";
import { cookieName, cookieOf, type Authentication } from "./identity.js";

/** How long somebody may take at the login service. */
const AWAY_MS = 10 * 60_000;
const PATIENCE_MS = 20_000;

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
    return r.login ? enter(r, () => people.begin(r.by.id)) : { you: r.identity! };
  }, { external: true });

  // ---- at a login service, through a plugin
  /** Who is away at the login service. Lost with a restart; they start again. */
  const away = new Map<string, { browser: string; until: number; returnTo: string; callback: string; keep: unknown }>();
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
      refuse(r.res, err);
    }
  }, { anybody: true });
  route("GET", "/login/callback", async (r) => {
    try {
      const state = r.query.get("state") ?? "";
      const began = away.get(state);
      away.delete(state); // once
      // Or somebody could be made to log in as somebody else, by a link.
      if (!began || began.until < Date.now() || began.browser !== cookieOf(allowed, r.req, "start")) throw new Error("this login was not started in this browser, or it took too long");
      const url = new URL(r.req.url!, began.callback);
      const who = await within(provider().finish({ url, callback: began.callback, state, keep: began.keep }), PATIENCE_MS, "the login");
      await enter(r, () => people.welcome(who));
      cookie(r, "start", "", 0);
      goTo(r.res, began.returnTo);
    } catch (err) {
      log(`login failed: ${String(err instanceof Error ? err.message : err).replace(/\p{Cc}/gu, " ").slice(0, 500)}`); // the address can say what it wants
      refuse(r.res, err);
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

  route("POST", "/logout", async (r): Promise<LogoutResponse> => {
    const keep = await untilStored("the end of a login could not be stored", () => people.signOut(r.by.id, r.login, r.body.everywhere === true), log);
    cookie(r, "login", "", 0);
    if (!r.login || !authentication.provider?.end) return { redirect: null };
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

/** What a browser shows that came back without being let in. */
function refuse(res: ServerResponse, err: unknown): void {
  const text = (err instanceof Error ? err.message : String(err)).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  res.writeHead(403, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff" });
  res.end(`<!doctype html><title>tjorch</title><p>You are not logged in: ${text}</p><p><a href="/">Try again</a></p>`);
}
