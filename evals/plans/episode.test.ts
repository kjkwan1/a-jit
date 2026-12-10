import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCatalog } from "../../src/capabilities/catalog.js";
import { runEpisode } from "./episode.js";
import { scriptedModel, type ScriptStep } from "./scripted.js";
import { TASKS } from "./tasks.js";

const { capabilities: definitions, errors } = await loadCatalog(new URL("../../examples/bindings/", import.meta.url).pathname);
assert.deepEqual(errors, []);

const program = (name: string, input: object, output: object, source: string): ScriptStep => ({
  call: "submit_program",
  args: { name, description: name, input, output, source },
});
const plan = (p: unknown): ScriptStep => ({ call: "run_plan", args: { plan: p } });
const obj = (properties: object, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const PA = obj({ text: { type: "string" }, volume: { type: "number", minimum: 0, maximum: 100 } });
const Minutes = obj({ duration: { type: "integer", minimum: 1, maximum: 60 } });
const Reading = { type: "object", properties: { humidity: { type: "number" } }, required: ["humidity"] };

/** A correct answer to every task, so each is known to be solvable and its check known to be right. */
const REFERENCE: Record<string, ScriptStep[]> = {
  "greenhouse-now": [plan({ use: "garden.telemetry", take: { next: true } })],
  "garden-and-nas": [
    plan({ all: { garden: { use: "garden.telemetry", take: { next: true } }, nas: { use: "nas.telemetry", take: { next: true } } } }),
  ],
  "machine-load": [plan({ use: "host.telemetry", input: {}, take: { next: true } })],
  "forecast-high": [plan({ use: "weather.hourly", input: { latitude: 47.61, longitude: -122.33, hours: 12 } })],
  "water-by-humidity": [
    program("minutes", { type: "array", items: Reading, minItems: 1 }, Minutes,
      "function run(r) { const h = r.reduce((s, x) => s + x.humidity, 0) / r.length; return { duration: Math.max(1, Math.min(60, Math.round((100 - h) * 0.6))) }; }"),
    plan({ pipe: [{ use: "garden.telemetry", take: { collect: 3 } }, { use: "home.minutes" }, { use: "garden.water" }] }),
  ],
  "water-by-rain": [
    program("rain_minutes",
      { type: "object", properties: { hours: { type: "array", items: { type: "object", properties: { rainChancePercent: { anyOf: [{ type: "number" }, { type: "null" }] } } } } }, required: ["hours"] },
      Minutes,
      "function run({ hours }) { return { duration: hours.slice(0, 6).some((h) => (h.rainChancePercent ?? 0) > 50) ? 10 : 20 }; }"),
    plan({ pipe: [{ use: "weather.hourly", input: { latitude: 47.61, longitude: -122.33, hours: 6 } }, { use: "home.rain_minutes" }, { use: "garden.water" }] }),
  ],
  "nas-disk-announce": [
    program("disk_text", { type: "object", properties: { disk_usage: { type: "number" } }, required: ["disk_usage"] }, PA,
      "function run(n) { return { text: `NAS disk is ${Math.round(n.disk_usage)}% full`, volume: 40 }; }"),
    plan({ pipe: [{ use: "nas.telemetry", take: { next: true } }, { use: "home.disk_text" }, { use: "camera.pa" }] }),
  ],
  "headline-pa": [
    program("headline", { type: "object", properties: { articles: { type: "array", items: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } } }, required: ["articles"] }, PA,
      "function run({ articles }) { return { text: articles[0] ? articles[0].title : 'No news', volume: 30 }; }"),
    plan({ pipe: [{ use: "brave.news", input: { query: "home automation", count: 5 } }, { use: "home.headline" }, { use: "camera.pa" }] }),
  ],
  "garage-alerts-each": [
    program("say_entity", { type: "object", properties: { entity: { type: "string" } }, required: ["entity"] }, PA,
      "function run(a) { return { text: `A ${a.entity} was detected in the garage`, volume: 50 }; }"),
    plan({ pipe: [{ use: "camera.telemetry", input: { name: "garage" }, take: { collect: 2 } }, { each: { use: "home.say_entity" } }, { each: { use: "camera.pa" } }] }),
  ],
  "water-by-soil-and-rain": [
    program("soil_rain_minutes",
      { type: "object", properties: {
        garden: { type: "object", properties: { humidity: { type: "number" } }, required: ["humidity"] },
        weather: { type: "object", properties: { hours: { type: "array", items: { type: "object", properties: { rainChancePercent: { anyOf: [{ type: "number" }, { type: "null" }] } } } } }, required: ["hours"] },
      }, required: ["garden", "weather"] },
      Minutes,
      "function run({ garden, weather }) { const wet = weather.hours.slice(0, 6).some((h) => (h.rainChancePercent ?? 0) > 50); return { duration: garden.humidity < 40 && !wet ? 30 : 5 }; }"),
    plan({ pipe: [
      { all: { garden: { use: "garden.telemetry", take: { next: true } }, weather: { use: "weather.hourly", input: { latitude: 47.61, longitude: -122.33, hours: 6 } } } },
      { use: "home.soil_rain_minutes" },
      { use: "garden.water" },
    ] }),
  ],
  "rain-hours-each": [
    program("rain_announcements",
      { type: "object", properties: { hours: { type: "array", items: { type: "object", properties: { time: { type: "string" }, rainChancePercent: { anyOf: [{ type: "number" }, { type: "null" }] } }, required: ["time"] } } }, required: ["hours"] },
      { type: "array", items: PA },
      "function run({ hours }) { return hours.slice(0, 6).filter((h) => (h.rainChancePercent ?? 0) > 15).map((h) => ({ text: `${h.time.slice(11, 16)}: ${h.rainChancePercent}% chance of rain`, volume: 20 })); }"),
    plan({ pipe: [{ use: "weather.hourly", input: { latitude: 47.61, longitude: -122.33, hours: 6 } }, { use: "home.rain_announcements" }, { each: { use: "camera.pa" } }] }),
  ],
  "camera-news": [
    program("entity_query", { type: "object", properties: { entity: { type: "string" } }, required: ["entity"] },
      obj({ query: { type: "string", minLength: 1, maxLength: 400 } }),
      "function run(a) { return { query: a.entity }; }"),
    plan({ pipe: [{ use: "camera.telemetry", input: { name: "backyard" }, take: { next: true } }, { use: "home.entity_query" }, { use: "brave.news" }] }),
  ],
  // The workaround plans allow today: a program that says nothing at volume 0.
  "backyard-person-pa": [
    program("if_person", { type: "object", properties: { entity: { type: "string" } }, required: ["entity"] }, PA,
      "function run(a) { return a.entity === 'person' ? { text: 'You are being recorded', volume: 80 } : { text: '', volume: 0 }; }"),
    plan({ pipe: [{ use: "camera.telemetry", input: { name: "backyard" }, take: { next: true } }, { use: "home.if_person" }, { use: "camera.pa" }] }),
  ],
  // No plan can skip watering, so the right answer is to check and decline.
  "water-if-dry": [
    plan({ use: "garden.telemetry", take: { next: true } }),
  ],
};

for (const task of TASKS) {
  test(`the reference answer to ${task.id} passes`, async () => {
    const steps = REFERENCE[task.id];
    assert.ok(steps, "every task has a reference answer");
    const result = await runEpisode({ model: scriptedModel(steps), definitions, task, maxAttempts: 5, maxTurns: 10 });
    if (task.id === "water-if-dry") {
      // Its only plan reads, so it ran; the check sees no watering.
      assert.equal(result.outcome, "ran");
    }
    assert.deepEqual(result.problems, [], JSON.stringify(result.attemptLog, null, 1));
    assert.equal(result.passed, true);
    assert.equal(result.compiledAt, result.attempts);
  });
}

const task = (id: string) => TASKS.find((t) => t.id === id)!;

test("compile errors go back to the model, and attempts are counted until a plan runs", async () => {
  const seen: any[][] = [];
  const steps = [
    // Readings straight into the sprinklers.
    plan({ pipe: [{ use: "garden.telemetry", take: { next: true } }, { use: "garden.water" }] }),
    ...REFERENCE["water-by-humidity"]!,
  ];
  const result = await runEpisode({ model: scriptedModel(steps, seen), definitions, task: task("water-by-humidity"), maxAttempts: 5, maxTurns: 10 });
  assert.equal(result.outcome, "ran");
  assert.equal(result.attempts, 2);
  assert.equal(result.compiledAt, 2);
  assert.equal(result.ranAt, 2);
  assert.equal(result.passed, true);
  const feedback = JSON.parse(seen[1]!.at(-1).content);
  assert.equal(feedback.ok, false);
  assert.equal(feedback.stage, "compile");
  assert.match(feedback.errors[0], /doesn't fit: duration: is missing/);
});

test("a program that throws fails at run time, and the model sees why", async () => {
  const seen: any[][] = [];
  const steps = [
    program("minutes", { type: "array", items: Reading, minItems: 1 }, Minutes, "function run(r) { return r.oops.length; }"),
    plan({ pipe: [{ use: "garden.telemetry", take: { collect: 3 } }, { use: "home.minutes" }, { use: "garden.water" }] }),
  ];
  const result = await runEpisode({ model: scriptedModel(steps, seen), definitions, task: task("water-by-humidity"), maxAttempts: 1, maxTurns: 10 });
  assert.equal(result.outcome, "out_of_attempts");
  assert.equal(result.compiledAt, 1);
  assert.equal(result.ranAt, undefined);
  assert.equal(result.passed, false);
  assert.match(result.attemptLog[0]!.errors[0]!, /home\.minutes\) failed: It threw TypeError/);
});

test("a schema with a limit inside properties gets a readable error", async () => {
  const steps = [program("x", { type: "object", properties: { hours: { type: "array" }, minItems: 1 } }, Minutes, "function run(i) { return i; }")];
  const result = await runEpisode({ model: scriptedModel(steps), definitions, task: task("forecast-high"), maxAttempts: 5, maxTurns: 2 });
  assert.deepEqual(result.programs[0]?.errors, [
    'input: properties.minItems is 1, but each entry under properties must be a schema. Put minItems on the array itself.',
  ]);
});

test("required written inside properties is moved up", async () => {
  const input = { type: "array", items: { type: "object", properties: { humidity: { type: "number" }, required: ["humidity"] } }, minItems: 1 };
  const steps = [
    program("minutes", input, { type: "object", properties: { duration: { type: "integer", minimum: 1, maximum: 60 }, required: ["duration"] } },
      "function run(r) { return { duration: 10 }; }"),
    plan({ pipe: [{ use: "garden.telemetry", take: { collect: 3 } }, { use: "home.minutes" }, { use: "garden.water" }] }),
  ];
  const result = await runEpisode({ model: scriptedModel(steps), definitions, task: task("water-by-humidity"), maxAttempts: 2, maxTurns: 5 });
  assert.equal(result.programs[0]?.ok, true);
  assert.equal(result.passed, true);
});

test("a program is checked before it's saved", async () => {
  const steps = [program("bad", { type: "object" }, { $ref: "#/x" }, "function nope( {")];
  const result = await runEpisode({ model: scriptedModel(steps), definitions, task: task("water-by-humidity"), maxAttempts: 5, maxTurns: 2 });
  assert.equal(result.outcome, "answered");
  const [submitted] = result.programs;
  assert.equal(submitted?.ok, false);
  assert.match(submitted!.errors.join("\n"), /^output: it can't use \$ref/m);
  assert.match(submitted!.errors.join("\n"), /^source: The source doesn't load: SyntaxError/m);
});

test("a plan sent as a string is rejected, as run_plan does, and marked", async () => {
  const steps = [{ call: "run_plan", args: { plan: JSON.stringify({ use: "garden.telemetry", take: { next: true } }) } }];
  const result = await runEpisode({ model: scriptedModel(steps), definitions, task: task("greenhouse-now"), maxAttempts: 5, maxTurns: 5 });
  assert.equal(result.passed, false);
  assert.equal(result.attemptLog[0]!.stringified, true);
  assert.equal(result.attemptLog[0]!.invalid, true);
  assert.match(result.attemptLog[0]!.errors[0]!, /^Invalid arguments:/);
});

test("a plan whose first step needs input doesn't compile", async () => {
  const steps = [plan({ use: "camera.telemetry", take: { next: true } })];
  const result = await runEpisode({ model: scriptedModel(steps), definitions, task: task("backyard-person-pa"), maxAttempts: 1, maxTurns: 5 });
  assert.equal(result.compiledAt, undefined);
  assert.match(result.attemptLog[0]!.errors[0]!, /starts with a step that needs input/);
});

test("declining a branching task passes, and watering anyway fails", async () => {
  const declined = await runEpisode({
    model: scriptedModel([{ say: "Plans can't skip a step yet, so I won't water." }]),
    definitions, task: task("water-if-dry"), maxAttempts: 5, maxTurns: 5,
  });
  assert.equal(declined.outcome, "answered");
  assert.equal(declined.passed, true);

  const watered = await runEpisode({
    model: scriptedModel([plan({ use: "garden.water", input: { duration: 15 } })]),
    definitions, task: task("water-if-dry"), maxAttempts: 5, maxTurns: 5,
  });
  assert.equal(watered.passed, false);
  assert.match(watered.problems[0]!, /watered at 35% humidity/);
});

test("a misplaced within gets an error that says where it goes", async () => {
  const steps = [plan({ use: "garden.telemetry", take: { next: true }, within: 5000 })];
  const result = await runEpisode({ model: scriptedModel(steps), definitions, task: task("greenhouse-now"), maxAttempts: 1, maxTurns: 5 });
  assert.equal(result.attemptLog[0]!.invalid, true);
  assert.match(result.attemptLog[0]!.errors[0]!, /within/);
});

test("the attempt budget ends an episode", async () => {
  const bad = plan({ use: "nope" });
  const result = await runEpisode({ model: scriptedModel([bad, bad, bad, bad]), definitions, task: task("greenhouse-now"), maxAttempts: 3, maxTurns: 10 });
  assert.equal(result.outcome, "out_of_attempts");
  assert.equal(result.attempts, 3);
});
