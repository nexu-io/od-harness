import type { ResolvedArg } from "./types.ts";

interface PackageOption {
  readonly flag: string;
  readonly directory: boolean;
  readonly filter: boolean;
  readonly operand: string | null;
  readonly enabled: boolean;
  readonly nextIndex: number;
  readonly known: boolean;
  readonly mightTakeValue: boolean;
}

const DIRECTORY_FLAGS: Readonly<Record<string, readonly string[]>> = {
  npm: ["--prefix", "-C"],
  pnpm: ["--dir", "-C"],
  yarn: ["--cwd"],
  bun: ["--cwd"],
};

const FILTER_FLAGS: Readonly<Record<string, readonly string[]>> = {
  npm: ["-w", "--workspace"],
  pnpm: ["--filter", "-F", "--filter-prod"],
  yarn: ["--include", "--exclude"],
  bun: ["--filter", "-F", "--filter-prod"],
};

const VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  npm: [
    "--before",
    "--enjoy-by",
    "--message",
    "-m",
    "--package",
    "--call",
    "-c",
    "-L",
    "--only",
    "--depth",
    "--fetch-retries",
    "--fetch-timeout",
    "--install-strategy",
    "--logs-dir",
    "--scope",
    "--proxy",
    "--https-proxy",
    "--loglevel",
    "--registry",
    "--userconfig",
    "--globalconfig",
    "--cache",
    "--script-shell",
    "--location",
    "--omit",
    "--include",
    "--tag",
    "--otp",
    "--access",
  ],
  pnpm: [
    "--reporter",
    "--loglevel",
    "--config",
    "--workspace-dir",
    "--store-dir",
    "--virtual-store-dir",
    "--modules-dir",
    "--test-pattern",
    "--changed-files-ignore-pattern",
    "--resume-from",
    "--workspace-concurrency",
    "--state-dir",
    "--registry",
    "--env-file",
    "--npmrc-auth-file",
    "--workspace-packages",
    "--https-proxy",
    "--http-proxy",
    "--no-proxy",
  ],
  yarn: ["--mode", "--config"],
  bun: ["--config", "-c", "--env-file"],
};

const SWITCHES = new Set([
  "-r",
  "-s",
  "-w",
  "-ws",
  "--recursive",
  "--workspaces",
  "--workspace-root",
  "--include-workspace-root",
  "--silence",
  "--silent",
  "--verbose",
  "--if-present",
  "--ignore-scripts",
  "--offline",
  "--prefer-offline",
  "--color",
]);

const NPM_COLOR_VALUES = new Set(["always", "true", "false"]);

export function isScriptPackageManager(manager: string): boolean {
  return Object.hasOwn(DIRECTORY_FLAGS, manager);
}

export function readPackageOption(
  manager: string,
  args: readonly ResolvedArg[],
  index: number,
): PackageOption | null {
  const argument = args[index];
  const value = argument?.value ?? argument?.segments?.[0];
  if (!value?.startsWith("-") || value === "--") return null;
  const equals = value.indexOf("=");
  // A dynamic suffix in -C"$DIR" or -F"$PKG" belongs to this word, not the next one.
  const attached =
    manager === "pnpm" && /^-[CF]/.test(value) && (value.length > 2 || argument?.value === null);
  const spelling = attached ? value.slice(0, 2) : equals < 0 ? value : value.slice(0, equals);
  const flag =
    manager === "npm" && /^--on(?:l|ly)?$/.test(spelling)
      ? "--only"
      : manager === "npm" && spelling.startsWith("--prod") && "--production".startsWith(spelling)
        ? "--production"
        : spelling;
  const directory = DIRECTORY_FLAGS[manager]?.includes(flag) ?? false;
  const filter = FILTER_FLAGS[manager]?.includes(flag) ?? false;
  const isSwitch = SWITCHES.has(flag) || (manager === "npm" && flag === "--json");
  const following = args[index + 1]?.value;
  const booleanValue = manager === "npm" && (following === "true" || following === "false");
  const colorValue =
    manager === "npm" && flag === "--color" && following != null && NPM_COLOR_VALUES.has(following);
  const takesValue =
    directory || filter || VALUE_FLAGS[manager]?.includes(flag) || colorValue || booleanValue;
  const offset = attached && equals !== 2 ? 2 : equals < 0 ? null : equals + 1;
  const operand =
    offset === null
      ? takesValue
        ? (args[index + 1]?.value ?? null)
        : null
      : (argument?.value?.slice(offset) ?? null);
  return {
    flag,
    directory,
    filter,
    operand,
    enabled: operand !== "false",
    nextIndex: index + (offset === null && takesValue ? 2 : 1),
    known: directory || filter || isSwitch || (VALUE_FLAGS[manager]?.includes(flag) ?? false),
    mightTakeValue: offset === null && !takesValue && !isSwitch && !flag.startsWith("--no-"),
  };
}
