import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { CheckProvider, PluginApi } from "@tjorch/plugin-api";
import plugin from "./index.ts";

test("waits until the page shows the text", async () => {
  // Only what the plugin uses has to be there.
  const checks = new Map<string, CheckProvider>();
  plugin.register({ checks: { register: (name: string, check: CheckProvider) => checks.set(name, check) } } as unknown as PluginApi);

  let shown = "Version 1";
  const site = createServer((_req, res) => res.end(shown)).listen(0);
  const url = `http://localhost:${(site.address() as AddressInfo).port}`;
  const look = () => checks.get("shows")!.poll({ url, text: "Version 2" });
  assert.deepEqual(await look(), { done: false, evidence: { status: 200, found: false } });
  shown = "Version 2";
  assert.equal((await look()).done, true);
  site.close();
});
