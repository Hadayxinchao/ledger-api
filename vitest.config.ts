import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./test/global-setup.ts"],
    // All test files share one real PostgreSQL database.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
