import type { EpisodeResult } from "./episode.js";

// Turns episode results into the numbers the v1 claim is about: does a plan
// compile, within how many attempts, and did it then do what was asked.

const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : "-");
const mean = (xs: number[]) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : "-");

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

/** Errors with paths and numbers taken out, so the same mistake counts once. Names stay. */
const normalize = (error: string) =>
  error
    .split("\n")[0]!
    .replace(/plan(\.[\w[\]]+)*/g, "plan…")
    .replace(/\d+(\.\d+)?/g, "N")
    .slice(0, 140);

export function summarize(results: EpisodeResult[], maxAttempts: number): string {
  const byTask = new Map<string, EpisodeResult[]>();
  for (const r of results) byTask.set(r.task, [...(byTask.get(r.task) ?? []), r]);

  const rows = [["task", "kind", "passed", "compiled", "ran", "attempts to compile", "programs sent (failed)", "outcomes"]];
  for (const [task, rs] of byTask) {
    const outcomes = new Map<string, number>();
    for (const r of rs) outcomes.set(r.outcome, (outcomes.get(r.outcome) ?? 0) + 1);
    const programs = rs.flatMap((r) => r.programs);
    rows.push([
      task,
      rs[0]!.kind,
      `${rs.filter((r) => r.passed).length}/${rs.length}`,
      `${rs.filter((r) => r.compiledAt).length}/${rs.length}`,
      `${rs.filter((r) => r.ranAt).length}/${rs.length}`,
      mean(rs.flatMap((r) => (r.compiledAt ? [r.compiledAt] : []))),
      `${programs.length} (${programs.filter((p) => !p.ok).length})`,
      [...outcomes].map(([o, n]) => `${o} ${n}`).join(", "),
    ]);
  }

  const lines = ["", table(rows), ""];

  // The claim itself: a plan with a program compiles within a few attempts.
  const curve = (rs: EpisodeResult[]) =>
    Array.from({ length: maxAttempts }, (_, i) => pct(rs.filter((r) => r.compiledAt && r.compiledAt <= i + 1).length, rs.length));
  const kinds = ["direct", "program", "branching"] as const;
  const curveRows = [["compiled within", ...Array.from({ length: maxAttempts }, (_, i) => `${i + 1}`)]];
  for (const kind of kinds) {
    const rs = results.filter((r) => r.kind === kind);
    if (rs.length) curveRows.push([`${kind} (${rs.length})`, ...curve(rs)]);
  }
  curveRows.push([`all (${results.length})`, ...curve(results)]);
  lines.push(table(curveRows), "");

  const passed = results.filter((r) => r.passed).length;
  const tokens = results.reduce((s, r) => s + r.promptTokens + r.completionTokens, 0);
  const stringified = results.flatMap((r) => r.attemptLog).filter((a) => a.stringified).length;
  const badCalls = results.reduce((s, r) => s + r.badToolCalls, 0);
  lines.push(
    `Passed ${passed} of ${results.length} (${pct(passed, results.length)}). ` +
      `Mean time ${mean(results.map((r) => r.ms / 1000))} s, ${Math.round(tokens / Math.max(1, results.length))} tokens per episode.`,
  );
  if (stringified) lines.push(`${stringified} plans were sent as JSON strings. The real run_plan rejects those.`);
  if (badCalls) lines.push(`${badCalls} tool calls named no tool or had arguments that weren't JSON.`);
  const errored = results.filter((r) => r.outcome === "error");
  if (errored.length) lines.push(`${errored.length} episodes failed at the endpoint, first: ${errored[0]!.error}`);

  const errors = new Map<string, number>();
  for (const r of results) {
    for (const a of r.attemptLog) for (const e of a.errors) errors.set(normalize(e), (errors.get(normalize(e)) ?? 0) + 1);
    for (const p of r.programs) for (const e of p.errors) errors.set(normalize(e), (errors.get(normalize(e)) ?? 0) + 1);
  }
  const top = [...errors].sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (top.length) lines.push("", "Most common errors:", ...top.map(([e, n]) => `  ${String(n).padStart(3)}  ${e}`));

  const problems = results.filter((r) => r.problems.length);
  if (problems.length) {
    lines.push("", "Plans that ran but didn't do what was asked:");
    for (const r of problems) lines.push(`  ${r.task} #${r.trial + 1}: ${r.problems.join("; ")}`);
  }
  return lines.join("\n");
}
