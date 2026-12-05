import { lstatSync } from "node:fs";
import path from "node:path";
import { errorCode } from "./fs-errors.ts";
import { ignoredTrackedFiles, listFiles, repositoryRoot } from "./git.ts";
import { finding, type Finding } from "./reporter.ts";

const configPaths = [
  ":(glob)**/.oxlintrc*",
  ":(glob)**/oxlint.config.*",
  ":(glob)**/.eslintignore",
];
const configExemption =
  "Ask the repository owner to review a scoped override or ignorePatterns entry in the root .oxlintrc.json and document the reason.";
const ignoredTrackedExemption =
  "Git ignore rules cannot exempt tracked files. To keep the file tracked and skip it in Oxlint, remove the Git ignore match and ask the repository owner to review an ignorePatterns entry in the root .oxlintrc.json. Document the reason.";
const docs = "https://github.com/nexu-io/od-harness/blob/main/docs/adopting.md#lint-scope";

interface Violation {
  file: string;
  message: string;
  finding: Finding;
}

function violation(
  file: string,
  description: string,
  fix: string,
  exemption = configExemption,
): Violation {
  return {
    file,
    message: `Violation: ${description} Fix: ${fix} Exemption: ${exemption} Docs: ${docs}`,
    finding: finding({
      ruleId: "lint-scope",
      file,
      line: 1,
      message: description,
      fix,
      exemption,
      docs,
    }),
  };
}

function workTreeEntryExists(root: string, file: string): boolean {
  try {
    return lstatSync(path.join(root, file), { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    if (errorCode(error) === "ENOTDIR") return false;
    throw error;
  }
}

export function lintScopeViolations(cwd: string): Violation[] {
  const root = repositoryRoot(cwd);
  const present = (file: string) => workTreeEntryExists(root, file);
  const configs = new Set(
    listFiles(root, configPaths).filter((file) => file !== ".oxlintrc.json" && present(file)),
  );
  const ignored = new Set(ignoredTrackedFiles(root, []).filter(present));
  return [
    ...Array.from(configs, (file) =>
      path.posix.basename(file) === ".eslintignore"
        ? violation(file, ".eslintignore changes the files Oxlint checks.", "Remove .eslintignore.")
        : violation(
            file,
            "The root .oxlintrc.json is the only allowed Oxlint configuration.",
            "Remove this configuration and move any needed settings into the root .oxlintrc.json.",
          ),
    ),
    ...Array.from(ignored, (file) =>
      violation(
        file,
        "This file is tracked by Git but matched by an ignore rule. Oxlint can skip it.",
        "Find the rule with `git check-ignore -v --no-index -- <path>` and narrow it, or stop tracking the file if it is generated.",
        ignoredTrackedExemption,
      ),
    ),
  ];
}

export function lintScopeAnnotation(file: string, message: string): string {
  const escaped = file
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll(":", "%3A")
    .replaceAll(",", "%2C");
  return `::error file=${escaped},line=1::${message}`;
}
