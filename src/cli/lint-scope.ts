import path from "node:path";
import { ignoredTrackedFiles, listFiles, repositoryRoot } from "./git.ts";

const configPaths = [
  ":(glob)**/.oxlintrc*",
  ":(glob)**/oxlint.config.*",
  ":(glob)**/.eslintignore",
];
const exemption =
  "Ask the repository owner to review a scoped override or ignorePatterns entry in the root .oxlintrc.json and document the reason.";
const docs = "https://github.com/nexu-io/od-harness/blob/main/docs/adopting.md#lint-scope";

function violation(
  file: string,
  description: string,
  fix: string,
): { file: string; message: string } {
  return {
    file,
    message: `Violation: ${description} Fix: ${fix} Exemption: ${exemption} Docs: ${docs}`,
  };
}

export function lintScopeViolations(cwd: string): { file: string; message: string }[] {
  const root = repositoryRoot(cwd);
  const configs = new Set(listFiles(root, configPaths));
  configs.delete(".oxlintrc.json");
  const ignored = new Set(ignoredTrackedFiles(root, []));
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
