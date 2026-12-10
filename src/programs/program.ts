import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Catalog } from '../capabilities/catalog.js';
import { request, type Capability, type Label } from '../capabilities/define.js';
import type { JsonSchema } from '../invokables/fits.js';
import { programSchemas } from '../schemas/source.js';
import { DEFAULT_LIMITS, describe, execute, type Limits, type ProgramSchemas } from './sandbox.js';

// Programs are the glue between steps: small modules of agent-written
// JavaScript that export Zod schemas for their input and output, and `run`.
// The schemas are evaluated in the sandbox when a program is submitted, and
// kept as JSON Schema for the host's fit check. They live in the agent's home
// and become capabilities, so plans and components use them like definitions.

/** Programs appear in the catalog under this prefix, e.g. `home.minutes`. */
export const HOME = 'home';

/** A program's own name, without the prefix. */
export const PROGRAM_NAME = /^[A-Za-z][\w-]{0,63}$/;

export type Program = {
  name: string;
  description: string;
  /** JSON Schema of its input, from the source's `input` export. */
  input: JsonSchema;
  /** JSON Schema of its output, from the source's `output` export. Checked on every run. */
  output: JsonSchema;
  /** JavaScript or TypeScript that exports `input`, `output` and `run`. */
  source: string;
  /** The session's labels when it was written. Its output always carries them. */
  labels: readonly Label[];
};

const LabelSchema = z.enum(['private', 'untrusted']);

const JsonSchemaObject = z.record(z.string(), z.unknown());

/** A program as it is saved on disk. */
const StoredProgram = z.strictObject({
  name: z.string().regex(PROGRAM_NAME),
  description: z.string(),
  input: JsonSchemaObject,
  output: JsonSchemaObject,
  source: z.string(),
  labels: z.array(LabelSchema),
});

/**
 * Turns a JSON Schema into a Zod schema the dispatcher can validate with, or
 * explains why it can't. Messages are for the model, which wrote the schema.
 */
export function toZod(schema: JsonSchema): z.ZodType {
  if (JSON.stringify(schema).includes('"$ref"')) throw new Error(`it can't be recursive. Write the type out in full.`);
  try {
    return z.fromJSONSchema(schema as z.core.JSONSchema.JSONSchema);
  } catch (err) {
    throw new Error(`isn't a JSON Schema we can read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The capability a program runs as. Its effect is always `none`, and nothing can leave through it. */
export function toCapability(program: Program, limits: Limits = DEFAULT_LIMITS): Capability {
  const outputSchema = toZod(program.output);
  const capability = request({
    description: program.description,
    tags: ['program'],
    effect: 'none',
    external: false,
    labels: program.labels,
    input: toZod(program.input),
    output: outputSchema,
    // The dispatcher parses the input before. The output is checked here too,
    // so a mismatch says it's the program's fault, not the plan's.
    binding: async (_, input) => {
      const output = await execute(program.source, input, limits);
      const parsed = outputSchema.safeParse(output);
      if (!parsed.success) {
        throw new Error(`its output didn't match its output schema. Fix the program's code or its schema:\n${z.prettifyError(parsed.error)}`);
      }
      return output;
    },
  });
  // The model reads a program's schemas as it wrote them.
  return { ...capability, schemaSource: programSchemas(program.source) };
}

/** What the agent submits. The schemas come from the source. */
export type ProgramDraft = Pick<Program, 'name' | 'description' | 'source'>;

/**
 * Checks a program before it is saved: its name, and that the source loads in
 * the sandbox and exports `run` and Zod schemas for `input` and `output`.
 * Gives the program with its schemas as JSON Schema, for the host's fit check,
 * or every problem found.
 */
export async function prepareProgram(
  draft: ProgramDraft,
  labels: readonly Label[],
  limits: Limits = DEFAULT_LIMITS,
): Promise<{ ok: true; program: Program } | { ok: false; errors: string[] }> {
  const errors: string[] = [];
  if (!PROGRAM_NAME.test(draft.name)) {
    errors.push(`name: use letters, digits, "_" and "-", starting with a letter, at most 64 characters.`);
  }
  let schemas: ProgramSchemas | undefined;
  try {
    schemas = await describe(draft.source, limits);
  } catch (err) {
    errors.push(`source: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (schemas) {
    for (const which of ['input', 'output'] as const) {
      try {
        // The same conversions the capability and `compile` will do, so what passes here can be run and fit-checked.
        z.toJSONSchema(toZod(schemas[which]), { io: which, reused: 'inline' });
      } catch (err) {
        errors.push(`${which}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (errors.length || !schemas) return { ok: false, errors };
  return { ok: true, program: { ...draft, input: schemas.input, output: schemas.output, labels: [...labels] } };
}

/** A file in the home that didn't load, and why. */
export type ProgramLoadError = { file: string; message: string };

/** The agent's programs, saved as JSON files in `<home>/programs`. */
export type ProgramStore = {
  /** Capabilities by their full name, e.g. `home.minutes`. Updates as programs are saved. */
  readonly capabilities: Catalog;
  get(name: string): Program | undefined;
  list(): Program[];
  /** Saves a program, replacing any with the same name. Validate it first. */
  save(program: Program): Promise<void>;
};

export const fullName = (name: string) => `${HOME}.${name}`;

/**
 * Opens an agent's home, loading the programs already in it. A file that fails
 * to load is skipped and reported, so the rest still load.
 */
export async function openHome(
  home: string,
  limits: Limits = DEFAULT_LIMITS,
): Promise<{ store: ProgramStore; errors: ProgramLoadError[] }> {
  const dir = join(home, 'programs');
  await mkdir(dir, { recursive: true });
  const programs = new Map<string, Program>();
  const capabilities = new Map<string, Capability>();
  const errors: ProgramLoadError[] = [];

  const add = (program: Program) => {
    capabilities.set(fullName(program.name), toCapability(program, limits));
    programs.set(program.name, program);
  };

  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.json')).sort()) {
    try {
      const program = StoredProgram.parse(JSON.parse(await readFile(join(dir, file), 'utf8')));
      if (file !== `${program.name}.json`) throw new Error(`It holds "${program.name}", so it should be named ${program.name}.json.`);
      add(program);
    } catch (err) {
      errors.push({ file, message: err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    errors,
    store: {
      capabilities,
      get: (name) => programs.get(name),
      list: () => [...programs.values()],
      save: async (program) => {
        const stored = StoredProgram.parse(program);
        const path = join(dir, `${stored.name}.json`);
        // Written whole, then moved into place, so a crash never leaves half a program.
        await writeFile(`${path}.tmp`, JSON.stringify(stored, null, 2));
        await rename(`${path}.tmp`, path);
        add(stored);
      },
    },
  };
}

/**
 * Definitions and programs as one catalog, for compiling plans and checking
 * contracts. It reads both maps on every lookup, so newly saved programs show
 * up without rebuilding anything. A definition always wins over a program of
 * the same name.
 */
export function liveCatalog(definitions: Catalog, programs: Catalog): Catalog {
  const merged = () => {
    const all = new Map(programs);
    for (const [name, capability] of definitions) all.set(name, capability);
    return all;
  };
  return {
    get size() {
      return merged().size;
    },
    get: (name) => definitions.get(name) ?? programs.get(name),
    has: (name) => definitions.has(name) || programs.has(name),
    forEach: (callback, thisArg) => merged().forEach((value, key) => callback.call(thisArg, value, key, merged())),
    entries: () => merged().entries(),
    keys: () => merged().keys(),
    values: () => merged().values(),
    [Symbol.iterator]: () => merged()[Symbol.iterator](),
  };
}
