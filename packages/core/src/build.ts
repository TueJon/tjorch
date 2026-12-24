import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
export const { version: VERSION } = JSON.parse(read("../package.json")) as { version: string };
const commit = existsSync(new URL("commit", import.meta.url)) ? read("commit").trim() : "";

/** The version and the commit this was built from, which `pnpm build` writes beside the compiled files. */
export const BUILD = commit ? `${VERSION}+${commit}` : VERSION;
