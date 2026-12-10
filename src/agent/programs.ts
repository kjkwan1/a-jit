import { z } from "zod";
import type { Catalog } from "../capabilities/catalog.js";
import type { Label } from "../capabilities/define.js";
import { fullName, prepareProgram, type ProgramStore } from "../programs/program.js";
import { DEFAULT_LIMITS } from "../programs/sandbox.js";
import { tool } from "./tool.js";

export const SUBMIT_PROGRAM_DESCRIPTION =
  "Save a small program to your home, for use as a step in plans: the glue that reshapes one step's output " +
  "into the next step's input, or any logic over data. The source is a JavaScript or TypeScript module that exports " +
  "`input` and `output` as Zod schemas, written first, then `function run(input)` that returns the output synchronously, " +
  "as plain JSON data. `z` is available, with or without `import { z } from \"zod\"`; nothing else can be imported. " +
  "It runs sandboxed with no network, files, clock (no Date) or randomness (no Math.random), " +
  `within ${DEFAULT_LIMITS.timeMs} ms and ${DEFAULT_LIMITS.memoryBytes / 1024 / 1024} MB. ` +
  "Its output is checked against `output` on every run, so a tight schema (e.g. z.number().int().min(1).max(60)) " +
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
    input: z.object({
      name: z.string().describe('Letters, digits, "_" and "-", starting with a letter. Used in plans as "home.<name>".'),
      description: z.string().describe("What it computes, in one sentence."),
      source: z
        .string()
        .describe("The module: export const input = z...; export const output = z...; export function run(input) { ... }"),
    }),
    run: async (draft) => {
      const prepared = await prepareProgram(draft, [...sessionLabels()]);
      const errors = prepared.ok ? [] : prepared.errors;
      if (definitions.has(fullName(draft.name))) errors.unshift(`name: "${fullName(draft.name)}" is already a definition.`);
      if (!prepared.ok || errors.length) return { ok: false, errors };
      await store.save(prepared.program);
      return { ok: true, name: fullName(draft.name) };
    },
  }),
];
