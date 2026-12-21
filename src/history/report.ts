import { repositoryRoot, repositoryPrefix } from "../cli/git.ts";
import { childEnv } from "../cli/child-env.ts";
import { history, type History } from "./actions.ts";
import { fixes, type Finding } from "./evidence.ts";
import { cache, known } from "./known.ts";

function safeText(value: string): string {
  return value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll("::", "%3A%3A");
}

export function render(cwd: string, observed: History, changed: string[] = []): string {
  const { hints, warnings } = known(cwd, new Date().toISOString().slice(0, 10));
  const current = new Set(changed);
  const unique = new Map<string, Finding>();
  for (const item of observed.findings) {
    if (!unique.has(item.fingerprint)) unique.set(item.fingerprint, item);
  }
  const ordered = [...unique.values()].toSorted(
    (a, b) =>
      Number(current.has(b.file)) - Number(current.has(a.file)) ||
      Number(b.kind === "flaky") - Number(a.kind === "flaky"),
  );
  const rows = [...warnings];
  for (const item of ordered) {
    const tracked = hints.some((h) => h.fingerprint === item.fingerprint);
    const job = item.jobName === undefined ? "unknown job" : safeText(item.jobName);
    const jobDetails =
      !item.jobName && item.jobId
        ? ` (job id ${item.jobId}${item.jobUrl ? ` ${item.jobUrl}` : ""})`
        : "";
    const label = item.recovered
      ? `${job}${jobDetails} changed from failure to success`
      : item.kind === "flaky"
        ? "same case passed and failed"
        : item.kind === "ambiguous"
          ? "duplicate case names"
          : `${job}${jobDetails} failed`;
    rows.push(
      [
        item.file,
        item.kind,
        label,
        item.step ? "step " + item.step : "",
        tracked ? "known" : "",
        item.fingerprint,
        fixes[item.kind],
        "https://github.com/" +
          observed.repo +
          "/actions/runs/" +
          item.run +
          "/attempts/" +
          item.attempt,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  for (const h of hints) {
    if (!unique.has(h.fingerprint))
      rows.push([h.file, h.kind, "known", h.fingerprint, fixes[h.kind]].join(" "));
  }
  if (!rows.length && !observed.partial) return "";
  return [
    "Test/CI advisory (" +
      rows.length +
      " items" +
      (observed.partial ? ", history incomplete" : "") +
      ")",
    ...rows.slice(0, 3),
  ].join("\n");
}

export function historyReport(cwd: string, offline = false, changed: string[] = []): string {
  try {
    const root = repositoryRoot(cwd);
    const prefix = changed.length ? repositoryPrefix(cwd) : "";
    const observations = offline ? { repo: "", findings: [], partial: false } : history(root);
    if (
      !offline &&
      childEnv({}).GITHUB_ACTIONS !== "true" &&
      (!observations.partial || observations.findings.length)
    )
      cache(root, observations.findings);
    return render(
      root,
      observations,
      changed.map((file) => prefix + file),
    );
  } catch {
    return "Test/CI advisory unavailable.";
  }
}
