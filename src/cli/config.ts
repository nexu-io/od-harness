// .harness/config.json: owner-reviewed settings shared by the od-harness commands.
//
//   { "size": { "ignore": ["studio/src/generated/**"] },
//     "clones": { "ignore": ["**/templates/**"] } }
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EnvironmentError } from "./git.ts";

export const HARNESS_CONFIG = ".harness/config.json";

export class HarnessConfigError extends EnvironmentError {}

export interface HarnessConfig {
  /** Path patterns `od-harness size` does not count (see compilePathPatterns). */
  sizeIgnore: string[];
  /** Every glob `od-harness clones` leaves out: od-harness has no jscpd ignore list of its own. */
  clonesIgnore: string[];
}

const EXAMPLE = `{"size": {"ignore": ["path/pattern/**"]}, "clones": {"ignore": ["**/generated/**"]}}`;

function patterns(config: Record<string, unknown>, section: string): string[] {
  const value = config[section];
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG}: "${section}" must be an object, as in ${EXAMPLE}`,
    );
  }
  const ignore = (value as { ignore?: unknown }).ignore ?? [];
  if (!Array.isArray(ignore) || !ignore.every((p) => typeof p === "string")) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG}: ${section}.ignore must be an array of path patterns`,
    );
  }
  return ignore as string[];
}

export function readHarnessSettings(cwd: string): Record<string, unknown> {
  const file = path.join(cwd, HARNESS_CONFIG);
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch (error) {
    const reason = String(error).replace(/[\r\n]+/g, " ");
    throw new HarnessConfigError(
      `${HARNESS_CONFIG} is not valid JSON (${reason}). Expected ${EXAMPLE}.`,
    );
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG} must be a JSON object, for example ${EXAMPLE}.`,
    );
  }
  return config as Record<string, unknown>;
}

export function readHarnessConfig(cwd: string): HarnessConfig {
  const record = readHarnessSettings(cwd);
  return { sizeIgnore: patterns(record, "size"), clonesIgnore: patterns(record, "clones") };
}
