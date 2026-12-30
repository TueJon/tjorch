import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The tests of the core get the same compiled core as those of the other packages, which use its test helpers.
  resolve: { alias: { "@tjorch/core": fileURLToPath(new URL("packages/core/dist/index.js", import.meta.url)) } },
  test: { include: ["packages/*/test/**/*.test.ts"], testTimeout: 20_000, globalSetup: "scripts/test-root.ts",
    // An agent of TJorch may run these tests. Without this their `tjorch turn done` ends its own turn.
    env: { TJORCH_TURN: "", TJORCH_TASK: "", TJORCH_TOKEN: "", TJORCH_RUNNER: "" } },
});
