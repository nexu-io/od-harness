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
import { EnvironmentError, repositoryRoot, showFile } from "./git.ts";

interface Override {
  files: unknown;
  rules: Record<string, unknown>;
}

/** The rule settings of one configuration and whether type-aware rules can run. */
interface RuleView {
  rules: Record<string, unknown>;
  overrides: Override[];
  typeAware: boolean;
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
  const { rules, overrides, options } = record(config);
  return {
    rules: record(rules),
    overrides: (Array.isArray(overrides) ? overrides : []).map((o) => ({
      files: record(o).files ?? null,
      rules: record(record(o).rules),
    })),
    typeAware: record(options).typeAware === true,
  };
}

export const isOn = (setting: unknown): boolean => {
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
export function oxlintBin(cwd: string): string | null {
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

function oxlintJson(
  bin: string,
  cwd: string,
  args: string[],
): { value: unknown } | { error: string } {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const said = `${result.stderr ?? ""}${result.stdout ?? ""}`.replace(/\s+/g, " ").trim();
    return { error: said.slice(0, 300) || String(result.error ?? `exit ${result.status}`) };
  }
  try {
    return { value: JSON.parse(result.stdout) };
  } catch (error) {
    return { error: `unreadable output (${String(error)})` };
  }
}

/** The effective configuration of `file` (absolute), or why Oxlint could not print it. */
function printConfig(bin: string, file: string): RuleView | string {
  const result = oxlintJson(bin, path.dirname(file), ["-c", file, "--print-config"]);
  return "error" in result ? result.error : toView(result.value);
}

function readTypeAwareRules(bin: string, cwd: string): Set<string> {
  const command = "oxlint --rules --format json";
  const result = oxlintJson(bin, cwd, ["--rules", "--format", "json"]);
  if ("error" in result) throw new EnvironmentError(`${command} failed: ${result.error}`);
  if (!Array.isArray(result.value)) throw new EnvironmentError(`${command} did not return a list`);
  return new Set(
    result.value.map(record).flatMap(({ scope, value, type_aware }) => {
      if (type_aware !== true) return [];
      if (typeof scope !== "string" || typeof value !== "string") {
        throw new EnvironmentError(`${command} returned a type-aware rule without a name`);
      }
      return [`${scope}/${value}`];
    }),
  );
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
  let typeAwareRules: Set<string> | undefined;
  if (typeof head === "string" || typeof base === "string") {
    const why = typeof head === "string" ? `this change: ${head}` : `the base: ${String(base)}`;
    how = `the rules written in ${lintConfig}, because Oxlint could not print the effective configuration of ${why}`;
    head = parseRaw(existsSync(headFile) ? readFileSync(headFile, "utf8") : null);
    base = parseRaw(baseText);
  } else if (bin !== null && (!head.typeAware || !base.typeAware)) {
    // Oxlint prints severity settings even for type-aware rules that cannot run.
    typeAwareRules = readTypeAwareRules(bin, cwd);
  }
  const [after, before] = [head, base];
  return {
    turnsOn: (rule) => {
      const needsTypes = typeAwareRules?.has(rule) === true;
      if (needsTypes && !after.typeAware) return false;
      return (
        (isOn(after.rules[rule]) || after.overrides.some((o) => isOn(o.rules[rule]))) &&
        ((needsTypes && !before.typeAware) || settingsOf(after, rule) !== settingsOf(before, rule))
      );
    },
    how,
  };
}

export const launcherPaths: string[] = ["**/desktop/src/**", "**/electron/**", "**/launchers/**"];

// A single file cannot replace a whole launcher override. A glob rooted in a
// different directory still leaves the top-level launcher uncovered. Treat
// other patterns conservatively instead of guessing at glob containment.
function mayCoverLauncher(file: unknown, launcher: string): boolean {
  if (typeof file !== "string") return true;
  if (launcherPaths.includes(file) || !/[*?[\]{}()!\\]/.test(file)) return false;
  const directory = /^(?:\.\/)?([\w-]+)\//.exec(file)?.[1];
  return !directory || launcher.startsWith(`**/${directory}/`);
}

const combiningDocs =
  "https://github.com/nexu-io/od-harness/blob/main/docs/rules/no-swallowed-catch.md#combining-launcher-options";
const parameterDocs =
  "https://github.com/nexu-io/od-harness/blob/main/docs/rules/no-process-env.md#require-a-launcher-parameter";

export interface LauncherCheck {
  /** Root options a launcher override drops: `config-check` fails. */
  errors: string[];
  /** Launcher overrides that probably do not do what they say: printed, exit code unchanged. */
  notes: string[];
}

/** Checks the root `.oxlintrc.json` of the repository that contains `cwd`. */
export function checkLauncherOptions(cwd: string): LauncherCheck {
  const bin = oxlintBin(cwd);
  if (!bin) throw new EnvironmentError("Install Oxlint before checking the configuration.");
  const view = printConfig(bin, path.join(repositoryRoot(cwd), ".oxlintrc.json"));
  if (typeof view === "string") throw new EnvironmentError(`oxlint --print-config failed: ${view}`);
  const errors: string[] = [];
  const notes: string[] = [];
  for (const [rule, flag, key, dependent] of [
    ["od/no-process-env", "allowLauncherEnv", "registry", "requireLauncherEnvParameter"],
    ["od/no-swallowed-catch", "allowPromisifiedProbes", "cleanupCallees", null],
  ] as const) {
    const root = view.rules[rule];
    const keyAtRoot = Array.isArray(root) && isOn(root) && Object.hasOwn(record(root[1]), key);
    if (!keyAtRoot && !dependent) continue;
    const remaining = new Set(launcherPaths);
    for (const { files, rules } of view.overrides.toReversed()) {
      if (!Object.hasOwn(rules, rule)) continue;
      if (!Array.isArray(files)) break;
      const active = launcherPaths.filter((glob) => files.includes(glob) && remaining.delete(glob));
      for (const glob of remaining) {
        if (files.some((file) => mayCoverLauncher(file, glob))) remaining.delete(glob);
      }
      const setting = rules[rule];
      if (!active.length || !Array.isArray(setting) || !isOn(setting)) continue;
      const options = record(setting[1]);
      const where = `.oxlintrc.json: ${rule} for ${active.join(", ")}`;
      if (options[flag] === true) {
        if (keyAtRoot && !Object.hasOwn(options, key)) {
          errors.push(
            `.oxlintrc.json: ${rule} replaces root ${key} for ${active.join(", ")}. Include ${key} alongside ${flag} in a later override. See ${combiningDocs}.`,
          );
        }
      } else if (dependent && Object.hasOwn(options, dependent)) {
        const lost = keyAtRoot && !Object.hasOwn(options, key) ? ` and the root ${key}` : "";
        notes.push(
          `note: ${where} sets ${dependent}: ${JSON.stringify(options[dependent])} without ${flag}, so it has no effect and the override drops ${flag}${lost}. Include ${flag}: true${lost ? ` and ${key}` : ""} in the same tuple. See ${parameterDocs}.`,
        );
      }
    }
  }
  return { errors, notes };
}
