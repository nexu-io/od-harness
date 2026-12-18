# od-harness

Lint rules (`od/*`, ESLint plugin format, run by Oxlint), presets, the `od-harness` CLI and the reusable `harness-gates` workflow for OpenDesign repositories. Read `README.md` for the layout.

## Rules for changes

- Run `pnpm check` before you finish (format, lint, size, build, typecheck, test, knip). CI runs the same in `harness-gates`.
- Never disable a lint rule inline and never edit a baseline to get a change through. Fix the code.
- No file over 800 lines (tests and CSS: 1,500). Split instead.
- Rules may only use the ESLint API that Oxlint's JS plugins implement: no `parserServices`, no type information, options must be plain JSON. See `docs/decisions/0001-oxlint.md`.
- A new or changed rule needs, in the same change: cases in `test/rules/<rule>.cases.ts` (registered in `test/rules/index.ts`), the page `docs/rules/<rule>.md`, and an entry in a preset under `presets/rules/`. Messages use `message()` from `src/plugin/meta.ts` (violation, fix, exemption, docs link).
- `test/oxlint-conformance.test.ts` must stay green: Oxlint has to report exactly what RuleTester expects. Oxlint and its type-aware backend, the optional peer `oxlint-tsgolint`, are pinned to exact versions in `pnpm-workspace.yaml`. Every PR that upgrades Oxlint must upgrade `oxlint-tsgolint` in the same PR. Keep the upgrade in a change of its own, with this suite and `pnpm smoke` passing, and with `node scripts/hit-compare.ts <snapshot-dir>...` (after `pnpm build`) reporting identical file-and-line hit counts under ESLint and Oxlint for every exported `od/*` rule on opengame and openmotion checkouts (ADR 0001, "Upgrade risk").
- Source is run directly by Node's type stripping (the repo lints itself from `src/`): import with `.ts` extensions and use erasable TypeScript only (no enums, namespaces or parameter properties).
- Dependencies are pinned exactly through the pnpm catalog. `tools/ts-eslint-parser` exists only because typescript-eslint does not support TypeScript 7.0; do not import it outside tests and `scripts/hit-compare.ts`.
- Docs, messages and commits are in English.
- `.trial/` is local output of `pnpm trial` and `scripts/hit-compare.ts`; it is ignored and never committed.

## Security coding redlines

1. **Do not bypass security primitives**: Never call `puppeteer.launch`, `node:vm`, `sql.raw`, or `execFile`/`spawn` with `shell: true`, and never forward full `process.env` to untrusted subprocesses or workers. Reuse the repository's shared environment allowlist (`src/cli/child-env.ts`), sandbox wrappers, and error handling.
2. **Default-deny for new routes and entrypoints**: Any externally exposed API, RPC, or bridge route must explicitly declare authentication, role/PAT scope, workspace writable/frozen-state enforcement, rate limiting, and body size limits, with matching regression tests under `test/security/`.
3. **Explicit tenant and billing binding**: Never rely on implicit cross-request caches to determine the billed tenant; invalidate dependent caches on workspace/tenant switches and enforce atomic or locked quota deductions.
4. **Validate untrusted inputs before processing**: User-supplied media, archives, or code entering FFmpeg, Sharp, browsers, or disk must enforce size limits, magic-byte/format validation, and protocol/network isolation (`-protocol_whitelist file`, `limitInputPixels`, `Content-Security-Policy: sandbox`).
5. **No silent security waivers**: Never remove or weaken `.security/`, `.github/workflows/security-gate.yml`, or add a `security-waiver` comment without explicit security owner approval and an expiration date.
