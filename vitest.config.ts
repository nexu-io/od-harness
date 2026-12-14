import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Hook and CLI tests launch Node against the same TypeScript sources hundreds of times.
    // Share compiled code across those processes while keeping their module state isolated.
    env: {
      NODE_COMPILE_CACHE: path.join(import.meta.dirname, "node_modules/.cache/od-harness-tests"),
    },
    testTimeout: 60_000,
  },
});
