import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The tests of a package import its sources, and there is only to be one core.
  resolve: { alias: { "@tjorch/core": fileURLToPath(new URL("packages/core/src/index.ts", import.meta.url)) } },
  test: { include: ["packages/*/test/**/*.test.ts"], testTimeout: 20_000, globalSetup: "scripts/test-root.ts" },
});
