import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const harness = "@opendesignai/harness";
const bin = "node_modules/.bin/od-harness";

function matchesPackage(name: string, target: string): boolean {
  if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) return false;
  const installed = path.join("node_modules", name);
  const file = path.join(installed, "package.json");
  if (!existsSync(file)) return false;
  const root = realpathSync(installed);
  const relative = path.relative(root, target);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }
  const manifest = JSON.parse(readFileSync(file, "utf8")) as {
    name?: string;
    bin?: { "od-harness"?: string };
  };
  const entry = manifest.bin?.["od-harness"];
  if (manifest.name?.toLowerCase() !== harness || !entry) return false;
  return realpathSync(path.resolve(root, entry)) === target;
}

function checkBin(packages: string, required: boolean): boolean {
  if (!lstatSync(bin, { throwIfNoEntry: false })) return !required;
  accessSync(bin, constants.X_OK);
  const target = realpathSync(bin);
  const aliases: unknown = JSON.parse(packages);
  return (
    Array.isArray(aliases) &&
    lstatSync(target).isFile() &&
    [harness, ...aliases].some(
      (name: unknown) => typeof name === "string" && matchesPackage(name, target),
    )
  );
}

const [, , packages = "[]", required = "true"] = process.argv;
const message = `${bin} must resolve to the executable declared by ${harness} inside its installed package.`;
try {
  if (!checkBin(packages, required !== "false")) throw new Error(message);
} catch {
  console.error(`::error title=harness-gates::${message}`);
  process.exitCode = 1;
}
