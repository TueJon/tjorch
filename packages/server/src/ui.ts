import { createReadStream, existsSync, realpathSync, statSync, type Stats } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";

/** The small UI that comes along. */
const BUILT_IN = join(dirname(fileURLToPath(import.meta.url)), "../ui");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};
const PACKED = new Set([".html", ".js", ".css", ".json", ".webmanifest", ".svg", ".txt", ".map"]);

/** Files a build tool names by their content, as in `assets/index-Bx3k9_aQ.js`. Under the same name there is never anything else. */
const NAMED_BY_CONTENT = /^\/assets\/.+-[\w-]{8,}\.\w+$/;

/** A page runs, asks and embeds only what comes from this server. Styles may be inline: terminals and overlays write their own. */
const CONTENT_SECURITY = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Serves the web UI: the built-in one, or the files of a directory. They are static and hold no data; everything a
 * UI shows comes from the API. The page is `index.html` and routes behind `#`, so there is one address to serve.
 * Returns a function that answers a request, or says that there is no such file.
 */
export function createUi(directory = BUILT_IN): (req: IncomingMessage, res: ServerResponse, path: string) => boolean {
  if (!existsSync(join(directory, "index.html"))) throw new Error(`there is no web UI in ${directory}: it has no index.html`);

  /** The file behind a path, if it lies in the directory. Looked up each time, so that a new build is served without a restart. */
  const find = (path: string): { file: string; stats: Stats } | null => {
    try {
      const root = realpathSync(directory);
      const file = realpathSync(join(root, decodeURIComponent(path === "/" ? "/index.html" : path)));
      const inside = file.startsWith(root + sep) && !file.slice(root.length).includes(`${sep}.`);
      const stats = inside ? statSync(file) : null;
      return stats?.isFile() ? { file, stats } : null;
    } catch {
      return null; // not there, or no path at all
    }
  };

  return (req, res, path) => {
    const found = find(path);
    if (!found) return false;
    const { file, stats } = found;
    const type = extname(file);
    const etag = `"${stats.size.toString(36)}-${Math.round(stats.mtimeMs).toString(36)}"`;
    const headers: Record<string, string> = {
      "content-type": TYPES[type] ?? "application/octet-stream",
      "cache-control": NAMED_BY_CONTENT.test(path) ? "public, max-age=31536000, immutable" : "no-cache",
      etag,
      vary: "accept-encoding",
      "content-security-policy": CONTENT_SECURITY,
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
    };
    if (req.headers["if-none-match"]?.replace(/^W\//, "") === etag) {
      res.writeHead(304, headers).end();
      return true;
    }
    const packed = PACKED.has(type) && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    res.writeHead(200, { ...headers, ...(packed ? { "content-encoding": "gzip", etag: `W/${etag}` } : { "content-length": String(stats.size) }) });
    const content = createReadStream(file).on("error", () => res.destroy());
    (packed ? content.pipe(createGzip()) : content).pipe(res);
    return true;
  };
}
