import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// The docks of whoever runs the tests are none of their business.
const agentdock = mkdtempSync(join(tmpdir(), "tjorch-agentdock-"));

export default defineConfig({ test: { include: ["packages/*/test/**/*.test.ts"], testTimeout: 20_000, env: { AGENTDOCK_REGISTRY: join(agentdock, "registry.json"), AGENTDOCK_STATE_DIR: join(agentdock, "state") } } });
