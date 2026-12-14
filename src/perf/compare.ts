// A profile names a comparable runner and workload. Each observation is one
// execution, even if the same report was passed to the importer more than once.
export interface Sample {
  profile: string;
  run: string;
  source: string;
  load: "busy" | "unknown" | "normal";
  metrics: Record<string, number>;
}

export interface Metric {
  id: string;
  ms: number;
  count: number;
}

export interface Finding extends Metric {
  previous?: number;
  busy: boolean;
  budget: boolean;
}

export function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_][a-zA-Z0-9_.:/@+-]{0,239}$/.test(value) &&
    !value.includes("..") &&
    !value.includes("::")
  );
}

export function duration(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 604800000;
}

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return (
    ((sorted[Math.floor(sorted.length / 2)] ?? 0) +
      (sorted[Math.floor((sorted.length - 1) / 2)] ?? 0)) /
    2
  );
}

export function medians(samples: Sample[]): Metric[] {
  const groups = new Map<string, number[]>();
  const seen = new Set<string>();
  for (const sample of samples) {
    if (seen.has(sample.run)) continue;
    seen.add(sample.run);
    for (const [id, ms] of Object.entries(sample.metrics)) {
      if (!validId(id) || !duration(ms)) continue;
      const values = groups.get(id) ?? [];
      values.push(ms);
      groups.set(id, values);
    }
  }
  return Array.from(groups, ([id, values]) => {
    const count = values.length;
    const ms = median(values);
    return { id, count, ms };
  }).toSorted((a, b) => a.id.localeCompare(b.id));
}

export function baseline(samples: Sample[]): object {
  const profiles = [...new Set(samples.map((s) => s.profile))];
  return {
    version: 1,
    groups: profiles.map((profile) => {
      const group = samples.filter((s) => s.profile === profile);
      return {
        profile,
        sources: [...new Set(group.map((s) => s.source))],
        metrics: medians(group).filter((m) => m.count >= 3),
      };
    }),
  };
}

function references(data: unknown, profile: string): Map<string, number> {
  const result = new Map<string, number>();
  if (!profile || !object(data) || data.version !== 1 || !Array.isArray(data.groups)) return result;
  const matches = data.groups.filter((g: unknown) => object(g) && g.profile === profile);
  const group: unknown = matches[0];
  if (matches.length !== 1 || !object(group) || !Array.isArray(group.metrics)) return result;
  for (const m of group.metrics as unknown[]) {
    if (
      object(m) &&
      validId(m.id) &&
      duration(m.ms) &&
      typeof m.count === "number" &&
      Number.isSafeInteger(m.count) &&
      m.count >= 3
    )
      result.set(m.id, m.ms);
  }
  return result;
}

function excess(f: Finding): number {
  return f.ms - (f.previous ?? 15000);
}

// Avoid blaming individual files for a broadly slower, unconfirmed run.
// Neither the absolute budget nor a replicated regression is normalized.
function suiteFactor(metrics: Metric[], refs: Map<string, number>): number {
  const ratios = metrics.flatMap((m) => {
    const ref = refs.get(m.id);
    return m.id.startsWith("file/") && m.count < 3 && ref !== undefined && ref >= 500
      ? [m.ms / ref]
      : [];
  });
  if (ratios.length < 10 || ratios.filter((r) => r >= 1.25).length * 3 < ratios.length * 2)
    return 1;
  return median(ratios);
}

export function compare(samples: Sample[], data: unknown): Finding[] {
  const profile = samples[0]?.profile;
  if (profile === undefined || samples.some((s) => s.profile !== profile)) return [];
  const refs = references(data, profile);
  const busy = samples.some((s) => s.load !== "normal");
  const findings: Finding[] = [];
  const metrics = medians(samples);
  const factor = suiteFactor(metrics, refs);
  for (const m of metrics) {
    const previous = refs.get(m.id);
    const budget = m.id.startsWith("file/") && m.ms > 15000;
    const floor = m.id.startsWith("ci/") ? 10000 : 3000;
    const adjusted = m.id.startsWith("file/") && m.count < 3 ? m.ms / factor : m.ms;
    const slower =
      previous !== undefined && adjusted >= previous * 1.25 && adjusted - previous >= floor;
    if (budget || slower)
      findings.push({ ...m, busy, budget, ...(previous !== undefined && { previous }) });
  }
  return findings.toSorted((a, b) => excess(b) - excess(a));
}

function hint(id: string): string {
  if (id.startsWith("ci/"))
    return "Inspect the last finishing jobs. Consider separate runners for independent work and compare total runner minutes.";
  if (/cli|launcher|hook/i.test(id))
    return "Try async child processes, in-process CLI calls where isolation permits, Git template copies or NODE_COMPILE_CACHE.";
  if (/^file\/|test/i.test(id))
    return "Split long files or try describe.concurrent for independent cases with isolated fixtures.";
  return "After the build, run independent steps in parallel. Check for shared output directories first.";
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(2) + "s";
}

export function describeFinding(f: Finding): string {
  const { previous, ms } = f;
  const delta =
    previous === undefined
      ? ""
      : ` vs ${seconds(previous)} (${ms >= previous ? "+" : ""}${seconds(ms - previous)}, ${Math.round((ms / previous - 1) * 100)}%)`;
  const flags = [
    f.budget && "over 15s",
    f.count < 3 && "provisional",
    f.busy && "load high or unknown",
  ].filter(Boolean);
  return `Performance: ${f.id} ${seconds(ms)}${delta} [n=${f.count}${flags.map((v) => ", " + v).join("")}]. ${hint(f.id)}`;
}
