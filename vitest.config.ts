import { defineConfig } from "vitest/config";

// One test run for the whole monorepo. Tests live next to each module in test/.
export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "test/**/*.test.ts"],
    environment: "node",
  },
});
