import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./vitest.setup.mts"],
    // no module or state leakage across files
    isolate: true,
    include: ["tests/**/*.test.ts"],
  },
});
