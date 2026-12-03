import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    plugin: "src/plugin/index.ts",
    "eslint-comments": "src/eslint-comments/index.ts",
    cli: "src/cli/index.ts",
  },
  format: "esm",
  platform: "node",
  target: "node22.18",
  dts: { generator: "oxc" },
  exports: false,
});
