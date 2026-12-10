import { z } from "zod";
import type { Catalog } from "../capabilities/catalog.js";
import type { Label } from "../capabilities/define.js";
import { fullName, validateProgram, type ProgramStore } from "../programs/program.js";
import { DEFAULT_LIMITS } from "../programs/sandbox.js";
import { tool } from "./tool.js";

const JsonSchema = z.record(z.string(), z.unknown());

export const SUBMIT_PROGRAM_DESCRIPTION =
  "Save a small JavaScript program to your home, for use as a step in plans: the glue that reshapes one step's output " +
  "into the next step's input, or any logic over data. Write the input and output JSON Schemas first, then the source. " +
  "The source must define `function run(input) { ... }` that returns the output synchronously, as plain JSON data. " +
  "It runs sandboxed with no imports, network, files, clock (no Date) or randomness (no Math.random), " +
  `within ${DEFAULT_LIMITS.timeMs} ms and ${DEFAULT_LIMITS.memoryBytes / 1024 / 1024} MB. ` +
  "Its output is checked against the output schema on every run, so a tight schema (e.g. an integer from 1 to 60) " +
  "lets it fit inputs that need one. On success, returns its name for plans, e.g. \"home.minutes\". " +
  "On failure, returns the errors; fix them and submit again. Submitting an existing name replaces that program.";

/**
 * The tool that lets the agent write programs. `definitions` are checked so a
 * program can't take a name a definition already has, and `sessionLabels`
 * gives the labels of what the agent has read so far.
 */
export const programTools = (store: ProgramStore, definitions: Catalog, sessionLabels: () => ReadonlySet<Label>) => [
  tool({
    name: "submit_program",
    description: SUBMIT_PROGRAM_DESCRIPTION,
    // Property order is generation order: the schemas are decided before the code.
    input: z.object({
      name: z.string().describe('Letters, digits, "_" and "-", starting with a letter. Used in plans as "home.<name>".'),
      description: z.string().describe("What it computes, in one sentence."),
      input: JsonSchema.describe("JSON Schema of the input run() receives."),
      output: JsonSchema.describe("JSON Schema of what run() returns."),
      source: z.string().describe("JavaScript defining function run(input)."),
    }),
    run: async (args) => {
      const program = { ...args, labels: [...sessionLabels()] };
      const errors = await validateProgram(program);
      if (definitions.has(fullName(program.name))) errors.unshift(`name: "${fullName(program.name)}" is already a definition.`);
      if (errors.length) return { ok: false, errors };
      await store.save(program);
      return { ok: true, name: fullName(program.name) };
    },
  }),
];
