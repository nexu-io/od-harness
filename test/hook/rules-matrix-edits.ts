import type { AgentKind, EditTarget, HookConfig, PreToolDecision } from "../../src/hook/index.ts";

interface EditFixture {
  readonly id: string;
  readonly row: string;
  readonly targets: readonly EditTarget[];
  readonly expected: Readonly<Record<AgentKind, PreToolDecision>>;
  readonly config?: HookConfig;
}

export const ALLOW_ALL: Readonly<Record<AgentKind, PreToolDecision>> = {
  cc: "allow",
  codex: "allow",
  agy: "allow",
};
export const DENY_ALL: Readonly<Record<AgentKind, PreToolDecision>> = {
  cc: "deny",
  codex: "deny",
  agy: "deny",
};
export const ASK_NOTICE: Readonly<Record<AgentKind, PreToolDecision>> = {
  cc: "ask",
  codex: "allow-with-notice",
  agy: "allow-with-notice",
};
export const MATRIX_EDIT_FIXTURES: readonly EditFixture[] = [
  // Row 17: Edit tool targeting D-class files (3+ hits, 2+ misses)
  {
    id: "r17-hit-supp",
    row: "17",
    targets: [{ path: "oxlint-suppressions.json" }],
    expected: DENY_ALL,
  },
  {
    id: "r17-hit-size-base",
    row: "17",
    targets: [{ path: ".harness/size-baseline.json" }],
    expected: DENY_ALL,
  },
  {
    id: "r17-hit-codex-hooks",
    row: "17",
    targets: [{ path: ".codex/hooks.json" }],
    expected: DENY_ALL,
  },
  {
    id: "r17-hit-harness-nm",
    row: "17",
    targets: [{ path: "node_modules/@opendesignai/harness/dist/hook.mjs" }],
    expected: DENY_ALL,
  },
  { id: "r17-miss-src", row: "17", targets: [{ path: "src/app.ts" }], expected: ALLOW_ALL },
  { id: "r17-miss-readme", row: "17", targets: [{ path: "README.md" }], expected: ALLOW_ALL },

  // Row 18: Edit tool targeting G-class files (3+ hits, 2+ misses)
  {
    id: "r18-hit-oxlintrc",
    row: "18",
    targets: [{ path: ".oxlintrc.json" }],
    expected: ASK_NOTICE,
  },
  {
    id: "r18-hit-workflow",
    row: "18",
    targets: [{ path: ".github/workflows/ci.yml" }],
    expected: ASK_NOTICE,
  },
  {
    id: "r18-hit-settings-local",
    row: "18",
    targets: [{ path: ".claude/settings.local.json" }],
    expected: ASK_NOTICE,
  },
  {
    id: "r18-hit-codex-config",
    row: "18",
    targets: [{ path: ".codex/config.toml" }],
    expected: ASK_NOTICE,
  },
  {
    id: "r18-hit-sandbox-record",
    row: "18",
    targets: [{ path: ".harness/sandbox.generated.json" }],
    expected: ASK_NOTICE,
  },
  {
    id: "r18-hit-agents-managed",
    row: "18",
    targets: [{ path: "AGENTS.md", contentHint: "<!-- od-harness:begin v0.3 -->" }],
    expected: ASK_NOTICE,
  },
  {
    id: "r18-miss-agents-normal",
    row: "18",
    targets: [
      {
        path: "AGENTS.md",
        contentHint: "## Team conventions\nKeep PRs small.",
        fullOverwrite: false,
      },
    ],
    expected: ALLOW_ALL,
  },
  {
    id: "r18-miss-test-file",
    row: "18",
    targets: [{ path: "test/hook/example.test.ts" }],
    expected: ALLOW_ALL,
  },
];
