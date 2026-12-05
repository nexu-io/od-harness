// The `eslint-comments` plugin as the presets load it (dist/eslint-comments.mjs): every rule of
// @eslint-community/eslint-plugin-eslint-comments, which the build bundles into dist, with the
// hardening fixes of wrapper.ts. This entry exports the plugin and nothing else.
import upstream from "@eslint-community/eslint-plugin-eslint-comments";
import {
  type UpstreamRule,
  type WrappedPlugin,
  guardNoRestrictedDisable,
  wrapRule,
} from "./wrapper.ts";

const plugin: WrappedPlugin = {
  meta: { name: "eslint-comments" },
  rules: Object.fromEntries(
    Object.entries(upstream.rules as unknown as Record<string, UpstreamRule>).map(
      ([name, rule]) => [
        name,
        name === "no-restricted-disable" ? guardNoRestrictedDisable(rule) : wrapRule(rule),
      ],
    ),
  ),
};

export default plugin;
