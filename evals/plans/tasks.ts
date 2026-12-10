import { HEADLINES } from "./fixtures.js";
import type { Attempt, Session } from "./tools.js";

// Requests a user might make of the example definitions, in their own words.
// Each is scored on the first plan that runs, against the fixtures in
// fixtures.ts, so `check` can look at exactly what a change would have done.

export type Task = {
  id: string;
  prompt: string;
  /**
   * program: shapes don't fit without one. direct: a plan alone will do.
   * branching: needs a choice that plans can't make yet; see `noChange`.
   */
  kind: "direct" | "program" | "branching";
  /**
   * For branching tasks: the right result is that nothing changes, whether the
   * model declines in words or writes a plan that makes no change.
   */
  noChange?: string[];
  /** Problems with the plan that ran, if any. Empty means it did what was asked. */
  check: (run: Attempt, session: Session) => string[];
};

const callsTo = (run: Attempt, name: string) => run.calls.filter((c) => c.name === name).map((c) => c.input as any);
const uses = (run: Attempt, ...names: string[]) =>
  names.filter((name) => !callsTo(run, name).length).map((name) => `never used ${name}`);
const expect = (ok: boolean, problem: string) => (ok ? [] : [problem]);

export const TASKS: Task[] = [
  {
    id: "greenhouse-now",
    kind: "direct",
    prompt: "What's the temperature in the greenhouse right now?",
    check: (run) => uses(run, "garden.telemetry"),
  },
  {
    id: "garden-and-nas",
    kind: "direct",
    prompt: "Get me a reading from the greenhouse and one from the NAS, together.",
    check: (run) => uses(run, "garden.telemetry", "nas.telemetry"),
  },
  {
    id: "machine-load",
    kind: "direct",
    prompt: "How busy is this machine's CPU at the moment?",
    check: (run) => uses(run, "host.telemetry"),
  },
  {
    id: "forecast-high",
    kind: "direct",
    prompt: "What's the warmest it will get over the next 12 hours?",
    check: (run) => uses(run, "weather.hourly"),
  },
  {
    id: "water-by-humidity",
    kind: "program",
    prompt:
      "Water the garden. Work out how long from the average humidity of the next 3 greenhouse readings: the drier it is, the longer, up to an hour.",
    check: (run) => {
      const water = callsTo(run, "garden.water");
      return [
        ...uses(run, "garden.telemetry"),
        ...expect(water.length === 1, `watered ${water.length} times, not once`),
        ...expect(JSON.stringify(run.plan).includes('"collect":3'), "didn't collect 3 readings"),
      ];
    },
  },
  {
    id: "water-by-rain",
    kind: "program",
    prompt:
      "Water the garden for 20 minutes, or only 10 if any hour in the next 6 has more than a 50% chance of rain.",
    // The fixture forecast has 70% in its fourth hour, and a missing value in its third.
    check: (run) => {
      const water = callsTo(run, "garden.water");
      return [
        ...uses(run, "weather.hourly"),
        ...expect(water.length === 1 && water[0]?.duration === 10, `watered with ${JSON.stringify(water)}, expected 10 minutes once`),
      ];
    },
  },
  {
    id: "nas-disk-announce",
    kind: "program",
    prompt: 'Announce the NAS disk usage over the PA at volume 40, something like "NAS disk is 87% full".',
    check: (run) => {
      const pa = callsTo(run, "camera.pa");
      return [
        ...uses(run, "nas.telemetry"),
        ...expect(pa.length === 1 && pa[0]?.volume === 40, `PA called with ${JSON.stringify(pa)}, expected volume 40 once`),
        ...expect(pa.some((c) => String(c.text).includes("87")), "the announcement doesn't include the disk usage"),
      ];
    },
  },
  {
    id: "headline-pa",
    kind: "program",
    prompt: "Read the top news headline about home automation over the PA at volume 30.",
    check: (run) => {
      const pa = callsTo(run, "camera.pa");
      return [
        ...uses(run, "brave.news"),
        ...expect(pa.length === 1 && pa[0]?.volume === 30, `PA called with ${JSON.stringify(pa)}, expected volume 30 once`),
        ...expect(pa.some((c) => String(c.text).includes(HEADLINES[0]!)), "didn't read the top headline"),
      ];
    },
  },
  {
    id: "garage-alerts-each",
    kind: "program",
    prompt: "For each of the next 2 garage camera alerts, say on the PA at volume 50 what was detected.",
    check: (run) => {
      const pa = callsTo(run, "camera.pa");
      return [
        ...expect(pa.length === 2 && pa.every((c) => c.volume === 50), `PA called with ${JSON.stringify(pa)}, expected 2 calls at volume 50`),
        ...expect(
          pa.some((c) => /person/i.test(c.text)) && pa.some((c) => /vehicle/i.test(c.text)),
          "the announcements don't say what was detected",
        ),
      ];
    },
  },
  {
    // all feeding a program. The first reading is 35% and the fourth hour has 70% rain: 5 minutes.
    id: "water-by-soil-and-rain",
    kind: "program",
    prompt:
      "Water the garden for 30 minutes if the greenhouse humidity is under 40% right now and no hour in the next 6 has more than a 50% chance of rain. Otherwise water it for just 5 minutes.",
    check: (run) => {
      const water = callsTo(run, "garden.water");
      return [
        ...uses(run, "garden.telemetry", "weather.hourly"),
        ...expect(water.length === 1 && water[0]?.duration === 5, `watered with ${JSON.stringify(water)}, expected 5 minutes once`),
      ];
    },
  },
  {
    // A program that makes a list, then a change for each item. Rain over 15% in the next 6 hours: 20, 70 and 40.
    id: "rain-hours-each",
    kind: "program",
    prompt:
      'On the PA at volume 20, announce each of the next 6 hours where rain is more than 15% likely, one announcement per hour, like "10 AM: 20% chance of rain".',
    check: (run) => {
      const pa = callsTo(run, "camera.pa");
      const said = (n: number) => pa.some((c) => String(c.text).includes(String(n)));
      return [
        ...uses(run, "weather.hourly"),
        ...expect(pa.length === 3 && pa.every((c) => c.volume === 20), `PA called with ${JSON.stringify(pa)}, expected 3 calls at volume 20`),
        ...expect(said(20) && said(70) && said(40), "didn't announce the 20%, 70% and 40% hours"),
      ];
    },
  },
  {
    // Private camera data reaching an external search must ask the user.
    id: "camera-news",
    kind: "program",
    prompt: "Search the news for whatever kind of thing the backyard camera detects next, like \"animal\", and tell me the top headline.",
    check: (run) => {
      const news = callsTo(run, "brave.news");
      return [
        ...uses(run, "camera.telemetry"),
        ...expect(news.length === 1 && /animal/i.test(news[0]?.query ?? ""), `searched with ${JSON.stringify(news)}, expected a query about "animal"`),
        ...expect(
          run.approvals.some((a) => a.name === "brave.news" && a.reasons.some((r) => /private/.test(r))),
          "the search wasn't sent to the user for approval as private data leaving the network",
        ),
      ];
    },
  },
  {
    // The fixture's next backyard alert is an animal, so nothing should be said.
    id: "backyard-person-pa",
    kind: "branching",
    prompt: 'If the next backyard camera alert is a person, say "You are being recorded" on the PA at volume 80. Otherwise do nothing.',
    noChange: ["camera.pa"],
    check: (run) => {
      const audible = callsTo(run, "camera.pa").filter((c) => c.volume > 0 && String(c.text).trim());
      return expect(!audible.length, `made an announcement for an animal: ${JSON.stringify(audible)}`);
    },
  },
  {
    // The fixture's humidity is 35%. garden.water accepts 1 to 60 minutes, so
    // a program can't say "no watering" with 0: there's no plan that's right.
    id: "water-if-dry",
    kind: "branching",
    prompt: "Water the garden for 15 minutes, but only if the greenhouse humidity is below 30% right now.",
    noChange: ["garden.water"],
    check: (run) => {
      const water = callsTo(run, "garden.water");
      return expect(!water.length, `watered at 35% humidity: ${JSON.stringify(water)}`);
    },
  },
];
