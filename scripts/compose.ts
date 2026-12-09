import { createInterface } from "node:readline/promises";
import { loadCatalog } from "../src/capabilities/catalog.js";
import { toCapability } from "../src/programs/program.js";
import { compile, unlabelled } from "../src/invokables/invokable.js";
import { all, collect, next, pipe, use, type Plan } from "../src/invokables/plan.js";
import { describeInput } from "../src/sandbox/approvals.js";

// A place to play with plans, without a model or the page. Edit `plans` and run
// `npm run compose`. Approvals are asked here in the terminal.

const { capabilities: examples } = await loadCatalog(new URL("../examples/bindings/", import.meta.url).pathname);

// Glue between capabilities: a program, run in the QuickJS sandbox like one the agent wrote.
const garden = toCapability({
  name: "minutes",
  description: "Decide how long to water, from the greenhouse readings",
  input: { type: "array", items: { type: "object", properties: { humidity: { type: "number" } }, required: ["humidity"] }, minItems: 1 },
  // Without this range, the plan below wouldn't compile: garden.water stops at 60.
  output: {
    type: "object",
    properties: { duration: { type: "integer", minimum: 1, maximum: 60 } },
    required: ["duration"],
    additionalProperties: false,
  },
  source: `function run(readings) {
    const humidity = readings.reduce((sum, r) => sum + r.humidity, 0) / readings.length;
    return { duration: Math.min(60, Math.max(1, Math.round((100 - humidity) / 2))) };
  }`,
  labels: [],
});
const capabilities = new Map(examples).set("garden.minutes", garden);

const plans: Record<string, Plan> = {
  "Read two streams at once": all({ garden: next("garden.telemetry"), nas: next("nas.telemetry") }),
  "Water the garden by its average humidity": pipe(collect("garden.telemetry", 3), "garden.minutes", "garden.water"),
  "A mistake: readings straight into the sprinklers": pipe(next("garden.telemetry"), "garden.water"),
  "Another: changes can't run at once": all({ a: use("garden.water", { duration: 5 }), b: next("nas.telemetry") }),
};

const terminal = createInterface({ input: process.stdin, output: process.stdout });
const { signal } = new AbortController();

for (const [title, plan] of Object.entries(plans)) {
  console.log(`\n── ${title}\n${JSON.stringify(plan)}`);
  const result = compile(plan, capabilities);
  if (!result.ok) {
    console.log("Doesn't compile:", result.errors.join("\n"));
    continue;
  }
  console.log(`Effect: ${result.invokable.effect}`);
  try {
    const { value, labels } = await result.invokable.invoke(unlabelled(), {
      signal,
      approve: async ({ name, input, reasons }) => {
        const answer = await terminal.question(`Allow ${name} with ${describeInput(input)}? ${reasons.join(" ")} [y/N] `);
        return answer.trim().toLowerCase() === "y";
      },
    });
    console.log("Gave:", value, labels.size ? `(${[...labels].join(", ")})` : "");
  } catch (err) {
    console.log("Failed:", err instanceof Error ? err.message : err);
  }
}
terminal.close();
