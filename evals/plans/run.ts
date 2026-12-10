import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadCatalog } from "../../src/capabilities/catalog.js";
import { loadConfig } from "../../src/config.js";
import { runEpisode, type EpisodeResult } from "./episode.js";
import { endpointModel, listModels } from "./model.js";
import { summarize } from "./report.js";
import { TASKS } from "./tasks.js";

// npm run eval:plans -- --model <id> [options]. See evals/plans/README.md.

const { values: args } = parseArgs({
  options: {
    model: { type: "string" },
    "base-url": { type: "string" },
    "api-key": { type: "string" },
    tasks: { type: "string" },
    trials: { type: "string", default: "3" },
    "max-attempts": { type: "string", default: "5" },
    "max-turns": { type: "string", default: "16" },
    "max-tokens": { type: "string", default: "4096" },
    temperature: { type: "string" },
    "no-example": { type: "boolean", default: false },
    out: { type: "string", default: "evals/results" },
    list: { type: "boolean", default: false },
  },
});

const config = loadConfig();
const baseURL = args["base-url"] ?? config.baseURL;
const apiKey = args["api-key"] ?? config.apiKey;
const int = (name: keyof typeof args) => {
  const n = Number(args[name]);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number above 0`);
  return n;
};

if (args.list) {
  for (const task of TASKS) console.log(`${task.id.padEnd(22)} ${task.kind.padEnd(10)} ${task.prompt}`);
  process.exit(0);
}

const modelId = args.model ?? config.model;
if (!modelId) {
  const models = await listModels(baseURL, apiKey).catch((err) => {
    throw new Error(`No model named, and ${baseURL} didn't list any: ${err.message}`);
  });
  console.error(`Name a model with --model or AJIT_MODEL. ${baseURL} offers:\n  ${models.join("\n  ")}`);
  process.exit(1);
}

const wanted = args.tasks?.split(",").map((s) => s.trim());
const tasks = wanted ? TASKS.filter((t) => wanted.includes(t.id) || wanted.includes(t.kind)) : TASKS;
if (!tasks.length) throw new Error(`No tasks match "${args.tasks}". Try --list.`);

const { capabilities: definitions, errors } = await loadCatalog(new URL("../../examples/bindings/", import.meta.url).pathname);
for (const { file, message } of errors) console.warn(`Skipped ${file}: ${message}`);

const model = endpointModel({
  baseURL,
  apiKey,
  model: modelId,
  maxTokens: int("max-tokens"),
  ...(args.temperature === undefined ? {} : { temperature: Number(args.temperature) }),
});
const trials = int("trials");
const maxAttempts = int("max-attempts");
const maxTurns = int("max-turns");

console.log(`${modelId} at ${baseURL}: ${tasks.length} tasks × ${trials} trials, up to ${maxAttempts} attempts each.`);
const results: EpisodeResult[] = [];
for (const task of tasks) {
  for (let trial = 0; trial < trials; trial++) {
    const r = await runEpisode({ model, definitions, task, trial, maxAttempts, maxTurns, prompt: { example: !args["no-example"] } });
    results.push(r);
    const compiled = r.compiledAt ? `compiled on ${r.compiledAt}` : "never compiled";
    console.log(
      `  ${r.passed ? "pass" : "FAIL"}  ${task.id} #${trial + 1}: ${r.outcome}, ${compiled}, ${r.attempts} attempts, ` +
        `${r.programs.length} programs, ${(r.ms / 1000).toFixed(1)} s${r.error ? ` (${r.error})` : ""}`,
    );
  }
}

const summary = summarize(results, maxAttempts);
console.log(summary);

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const file = join(args.out!, `plans-${stamp}-${modelId.replace(/[^\w.-]+/g, "_")}.json`);
await mkdir(args.out!, { recursive: true });
await writeFile(
  file,
  JSON.stringify({ model: modelId, baseURL, trials, maxAttempts, maxTurns, example: !args["no-example"], summary, results }, null, 2),
);
console.log(`\nTranscripts and every attempt: ${file}`);
