import { lstatSync } from "node:fs";
import path from "node:path";
import type { Diagnostic } from "./diagnostic.ts";
import { errorCode } from "./fs-errors.ts";
import { ignoredTrackedFiles, listFiles, repositoryRoot } from "./git.ts";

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

function violation(
  kind: string,
  file: string,
  message: string,
  fix: string,
  exemption = configExemption,
): Diagnostic {
  return { file, kind, message, fix, exemption, docs };
}

function workTreeEntryExists(root: string, file: string): boolean {
  try {
    return lstatSync(path.join(root, file), { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    if (errorCode(error) === "ENOTDIR") return false;
    throw error;
  }
}

export function lintScopeViolations(cwd: string): Diagnostic[] {
  const root = repositoryRoot(cwd);
  const present = (file: string) => workTreeEntryExists(root, file);
  const configs = new Set(
    listFiles(root, configPaths).filter((file) => file !== ".oxlintrc.json" && present(file)),
  );
  const ignored = new Set(ignoredTrackedFiles(root, []).filter(present));
  return [
    ...Array.from(configs, (file) =>
      path.posix.basename(file) === ".eslintignore"
        ? violation(
            "alternate-config",
            file,
            ".eslintignore changes the files Oxlint checks.",
            "Remove .eslintignore.",
          )
        : violation(
            "alternate-config",
            file,
            "The root .oxlintrc.json is the only allowed Oxlint configuration.",
            "Remove this configuration and move any needed settings into the root .oxlintrc.json.",
          ),
    ),
    ...Array.from(ignored, (file) =>
      violation(
        "ignored-tracked-file",
        file,
        "This file is tracked by Git but matched by an ignore rule. Oxlint can skip it.",
        "Find the rule with `git check-ignore -v --no-index -- <path>` and narrow it, or stop tracking the file if it is generated.",
        ignoredTrackedExemption,
      ),
    ),
  ];
}
