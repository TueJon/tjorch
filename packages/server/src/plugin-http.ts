import type { IncomingMessage, ServerResponse } from "node:http";
import { API_PREFIX, type Identity } from "@tjorch/client";
import { CommandError, within, type Engine } from "@tjorch/core";
import type { HttpAnswer, HttpRequest } from "@tjorch/plugin-api";
import { readBody, send, STATUS } from "@tjorch/runner";
import type { AllowedHosts } from "./hosts.js";
import type { Authentication } from "./identity.js";

type Answer<R> = (request: R) => HttpAnswer | Promise<HttpAnswer>;
type Pages = Answer<HttpRequest & { by: Identity }>;

/** Where the addresses of plugins begin. */
const PREFIX = "/plugins/";
/** A page of a plugin lies beside the web UI, so a script in it could do whatever its reader may. */
const NO_SCRIPTS = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const isBrowser = (req: IncomingMessage): boolean => !!req.headers.accept?.includes("text/html");
const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** What the server itself says to somebody who sees it as a page. As an app on a phone there is no button to go back, so it has a link. */
function page(res: ServerResponse, status: number, html: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": NO_SCRIPTS, "x-content-type-options": "nosniff" });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>TJorch</title>${html}`);
}

export interface PluginHttpOptions {
  engine: Engine;
  authentication: Authentication;
  allowed: AllowedHosts;
  log: (message: string) => void;
  /** How long a plugin may take to answer. Default 10 s. */
  answerTimeoutMs?: number;
}

/**
 * What plugins answer below `/plugins/<name>/`. Who may ask is settled here, before a plugin hears of it: somebody who is
 * logged in, from no page of another site. Only for a webhook, a path the plugin has named, it is up to the plugin itself.
 */
export class PluginHttp {
  private readonly pages = new Map<string, Pages>();
  private readonly webhooks = new Map<string, Answer<HttpRequest>>();

  constructor(private readonly options: PluginHttpOptions) {}

  /** Returns the function that takes it away again. */
  register(plugin: string, answer: Pages): () => void {
    return this.add(this.pages, plugin, answer);
  }

  hasPage(plugin: string): boolean {
    return this.pages.has(plugin);
  }

  webhook(plugin: string, path: string, answer: Answer<HttpRequest>): () => void {
    if (!/^[\w-]+(\/[\w-]+)*$/.test(path)) throw new Error(`the path of a webhook is made of letters, digits and hyphens, not "${path}"`);
    return this.add(this.webhooks, `${plugin}/${path}`, answer);
  }

  private add<T>(to: Map<string, T>, name: string, answer: T): () => void {
    if (to.has(name)) throw new Error(`something answers at ${PREFIX}${name} already`);
    to.set(name, answer);
    return () => void to.delete(name);
  }

  /** Answers a request if its path is one of plugins. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (!url.pathname.startsWith(PREFIX)) return false;
    this.answer(req, res, url).catch((err: Error) => {
      const status = err instanceof CommandError ? STATUS[err.code] : 500;
      if (isBrowser(req)) return page(res, status, `<p>${escape(err.message)}</p><p><a href="/">Back to TJorch</a></p>`);
      send(res, status, { error: err.message, ...(err instanceof CommandError ? { code: err.code } : {}) });
    });
    return true;
  }

  private async answer(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { engine, authentication, allowed, log } = this.options;
    const below = url.pathname.slice(PREFIX.length);
    const plugin = below.split("/")[0]!;
    const { cookie: _, authorization: __, ...headers } = req.headers;
    const request = async (): Promise<HttpRequest> => ({ method: req.method!, path: below.slice(plugin.length) || "/", query: url.searchParams, headers, body: req.method === "GET" || req.method === "HEAD" ? Buffer.alloc(0) : await readBody(req) });

    let ask: (() => HttpAnswer | Promise<HttpAnswer>) | null = null;
    /** Whether it still answers: it may have been switched off while the request came in. */
    let there: () => boolean;
    const webhook = req.method === "POST" ? this.webhooks.get(below) : undefined;
    if (webhook) {
      const asked = await request();
      ask = () => webhook(asked);
      there = () => this.webhooks.get(below) === webhook;
    } else {
      const pages = this.pages.get(plugin);
      there = () => this.pages.get(plugin) === pages;
      if (pages) {
        // The same rules as for the API.
        if (req.method !== "GET" && req.method !== "HEAD" && !allowed.page(req.headers.origin)) throw new CommandError("forbidden", "a page of another site cannot do this");
        const caller = await authentication.identify(req);
        if (!caller) return this.unknown(req, res, url);
        const { identity, login } = caller;
        if (identity.kind === "person") engine.spaces.welcome(identity.id);
        const asked = await request();
        if (login && !authentication.people.has(login)) throw new CommandError("unauthorized", "you are signed out");
        ask = () => pages({ ...asked, by: identity });
      }
    }
    if (!ask || !there()) throw new CommandError("not_found", "there is nothing here");

    try {
      const { status = 200, headers: said = {}, body = "" } = await within(Promise.resolve(ask()), this.options.answerTimeoutMs ?? 10_000, `the plugin "${plugin}"`);
      const bytes = Buffer.from(body);
      const own = Object.fromEntries(Object.entries(said).map(([name, value]) => [name.toLowerCase(), value]));
      if (there()) return void res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-security-policy": NO_SCRIPTS, "x-content-type-options": "nosniff", "referrer-policy": "same-origin", ...own }).end(bytes);
    } catch (err) {
      // What a command refuses is for the person who wanted it. Anything else is the plugin's mistake, and nobody's business but the operator's.
      if (err instanceof CommandError && !webhook) throw err;
      log(`[${plugin}] did not answer ${req.method} ${url.pathname}: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error(`the plugin "${plugin}" could not answer; the log of the server says why`);
    }
    throw new CommandError("not_found", "there is nothing here");
  }

  /** Sends a browser to the login, and tells everything else that it needs one. */
  private unknown(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (req.method !== "GET" || !isBrowser(req)) throw new CommandError("unauthorized", "the server does not know who you are; present the operator token or log in");
    if (this.options.authentication.kind === "redirect") return void res.writeHead(302, { location: `${API_PREFIX}/login/start?return=${encodeURIComponent(url.pathname + url.search)}`, "cache-control": "no-store" }).end();
    page(res, 401, '<p>You are not logged in here. <a href="/">Log in</a> with your name and password, then open this page again. The operator token in the web UI does not count for this page: whoever uses that invites themself first (<code>tjorch person invite</code>).</p>');
  }
}
