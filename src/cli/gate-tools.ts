// Optional peers can be unrelated versions when the corresponding gate is off.
// Check the exact versions tested by this release before loading or spawning either tool.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseProjectJson, record } from "./agent-project.ts";
import { declaredDevTools } from "./harness-source.ts";
import { EnvironmentError } from "./git.ts";

export const versions = { jscpd: "5.4.3", knip: "6.50.0" };
const requirePeer = createRequire(import.meta.url);

function unavailable(tool: keyof typeof versions, reason: string, alias = false): EnvironmentError {
  const spec = `${alias ? "od-harness-knip@npm:" : ""}${tool}@${versions[tool]}`;
  return new EnvironmentError(
    `${tool} ${reason}. Install the gate tool with \`npm install -D -E ${spec}\` or \`pnpm add -D -E ${spec}\`.`,
  );
}

// knip's exports do not expose package.json. Start at the resolved entry and
// walk up to the package that owns it, including when installed under an alias.
function locate(tool: keyof typeof versions, aliasFrom?: string): string {
  const alias = aliasFrom !== undefined;
  try {
    const entry = alias
      ? createRequire(aliasFrom).resolve("od-harness-knip")
      : requirePeer.resolve(tool);
    let dir = path.dirname(entry);
    for (;;) {
      const file = path.join(dir, "package.json");
      if (existsSync(file)) {
        const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
        if (pkg.name === tool) {
          if (pkg.version !== versions[tool]) {
            throw unavailable(
              tool,
              `requires version ${versions[tool]} (found ${pkg.version})`,
              tool === "knip",
            );
          }
          return dir;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    // Older CLI-only releases have no resolvable JS entry. Read metadata
    // without importing code or accepting an unusable installation.
    if (tool === "jscpd") {
      let version: unknown;
      try {
        const file = requirePeer.resolve("jscpd/package.json");
        const pkg = JSON.parse(readFileSync(file, "utf8"));
        if (pkg.name === tool) version = pkg.version;
      } catch {
        throw unavailable(tool, "could not be resolved");
      }
      if (typeof version === "string" && version !== versions.jscpd) {
        throw unavailable(tool, `requires version ${versions.jscpd} (found ${version})`);
      }
    }
    throw unavailable(tool, "could not be resolved", alias);
  }
  throw unavailable(tool, "has no matching package manifest", alias);
}

export function loadJscpd(): typeof import("jscpd") {
  locate("jscpd");
  return requirePeer("jscpd") as typeof import("jscpd");
}

/** Resolve once from the head, even if the base later needs its own install. */
export function knipBin(cwd: string): string {
  const file = path.join(cwd, "package.json");
  const pkg = parseProjectJson(readFileSync(file, "utf8"), "package.json");
  const alias = record(pkg.devDependencies)?.["od-harness-knip"] !== undefined;
  return path.join(locate("knip", alias ? file : undefined), "bin/knip.js");
}

/** Check the same resolution paths as the gates, without executing either tool. */
export function checkGateTool(root: string, tool: keyof typeof versions): string {
  const deps = declaredDevTools(root);
  const alias = tool === "knip" && Object.hasOwn(deps, "od-harness-knip");
  const name = alias ? "od-harness-knip" : tool;
  const expected = (alias ? "npm:knip@" : "") + versions[tool];
  if (tool === "jscpd") locate(tool);
  else if (!existsSync(knipBin(root))) throw unavailable(tool, "has no executable", alias);
  if (deps[name] !== expected) {
    throw unavailable(tool, `needs an exact devDependency on ${name}`, alias);
  }
  return `${name}@${expected} is installed.`;
}
