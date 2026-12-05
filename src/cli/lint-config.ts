// Which rules a change to the lint configuration turns on. `ratchet` admits a new rule ID into
// the suppressions baseline in such a change only for these rules. Oxlint prints the effective
// configuration of a configuration file (`oxlint -c <file> --print-config`): `extends` resolved,
// categories expanded into rules, overrides as written. The base's file is read from a checkout
// of the base commit that resolves packages through the working tree's node_modules, so this is
// exact only when both sides extend the same presets, that is when the harness version did not
// change (`ratchet` keeps its broader condition for upgrades).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkoutCommit, linkNodeModules } from "./checkout.ts";
import { showFile } from "./git.ts";

interface Override {
  files: unknown;
  rules: Record<string, unknown>;
}

/** The rule settings of one configuration: top-level rules and overrides. */
interface RuleView {
  rules: Record<string, unknown>;
  overrides: Override[];
}

export interface RuleChanges {
  /** Whether this change turns `rule` on: on in the change, set differently at the base. */
  turnsOn(rule: string): boolean;
  /** How the two configurations were read, for messages. */
  how: string;
}

/** `value` if it is a plain object, otherwise an empty one. */
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toView(config: unknown): RuleView {
  const { rules, overrides } = record(config);
  return {
    rules: record(rules),
    overrides: (Array.isArray(overrides) ? overrides : []).map((o) => ({
      files: record(o).files ?? null,
      rules: record(record(o).rules),
    })),
  };
}

const isOn = (setting: unknown): boolean => {
  const severity = Array.isArray(setting) ? setting[0] : setting;
  return severity !== undefined && !["off", "allow", 0, "0"].includes(severity as string | number);
};

/** The settings of `rule`: its top-level value and every override that sets it, with its files. */
const settingsOf = (view: RuleView, rule: string): string =>
  JSON.stringify([
    view.rules[rule] ?? null,
    view.overrides.filter((o) => Object.hasOwn(o.rules, rule)).map((o) => [o.files, o.rules[rule]]),
  ]);

/** Oxlint's CLI script: the repository's own install first, else the peer of od-harness. */
function oxlintBin(cwd: string): string | null {
  for (const from of [path.join(cwd, "package.json"), import.meta.url]) {
    try {
      const manifest = createRequire(from).resolve("oxlint/package.json");
      return path.join(path.dirname(manifest), "bin/oxlint");
    } catch {
      // fail-open: Oxlint is not installed there; the next place is tried
    }
  }
  return null;
}

/** The effective configuration of `file` (absolute), or why Oxlint could not print it. */
function printConfig(bin: string, file: string): RuleView | string {
  const result = spawnSync(process.execPath, [bin, "-c", file, "--print-config"], {
    cwd: path.dirname(file),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const said = `${result.stderr ?? ""}${result.stdout ?? ""}`.replace(/\s+/g, " ").trim();
    return said.slice(0, 300) || String(result.error ?? `exit ${result.status}`);
  }
  try {
    return toView(JSON.parse(result.stdout));
  } catch (error) {
    return `unreadable output (${String(error)})`;
  }
}

function parseRaw(text: string | null): RuleView {
  if (text === null) return toView({});
  try {
    return toView(JSON.parse(text));
  } catch {
    return toView({});
  }
}

/**
 * The rules that this change's version of `lintConfig` (relative to `cwd`) turns on compared
 * with the one at `commit`: on at the top level or in an override, and set differently at the
 * base (another value, or other override files). Falls back to the rules written in the two
 * files when Oxlint cannot print either effective configuration (for example when it cannot load
 * a plugin), which admits only rules the change sets itself.
 */
export function ruleChanges(cwd: string, commit: string, lintConfig: string): RuleChanges {
  const headFile = path.join(cwd, lintConfig);
  const baseText = showFile(cwd, commit, lintConfig);
  const bin = oxlintBin(cwd);
  let head: RuleView | string = "Oxlint is not installed";
  let base: RuleView | string = head;
  if (bin !== null) {
    // A side without the file runs on Oxlint's defaults, as an empty configuration.
    const temp = mkdtempSync(path.join(tmpdir(), "od-harness-config-"));
    try {
      let file = headFile;
      if (!existsSync(file)) {
        file = path.join(temp, path.basename(lintConfig));
        writeFileSync(file, "{}\n");
      }
      head = printConfig(bin, file);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    if (typeof head !== "string") {
      const checkout = checkoutCommit(cwd, commit);
      try {
        linkNodeModules(checkout);
        const baseFile = path.join(checkout.dir, lintConfig);
        if (baseText === null) {
          mkdirSync(path.dirname(baseFile), { recursive: true });
          writeFileSync(baseFile, "{}\n");
        }
        base = printConfig(bin, baseFile);
      } finally {
        checkout.cleanup();
      }
    }
  }
  let how = "the effective configurations (oxlint --print-config)";
  if (typeof head === "string" || typeof base === "string") {
    const why = typeof head === "string" ? `this change: ${head}` : `the base: ${String(base)}`;
    how = `the rules written in ${lintConfig}, because Oxlint could not print the effective configuration of ${why}`;
    head = parseRaw(existsSync(headFile) ? readFileSync(headFile, "utf8") : null);
    base = parseRaw(baseText);
  }
  const [after, before] = [head, base];
  return {
    turnsOn: (rule) =>
      (isOn(after.rules[rule]) || after.overrides.some((o) => isOn(o.rules[rule]))) &&
      settingsOf(after, rule) !== settingsOf(before, rule),
    how,
  };
}
