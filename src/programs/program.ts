import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Catalog } from '../capabilities/catalog.js';
import { request, type Capability, type Label } from '../capabilities/define.js';
import type { JsonSchema } from '../invokables/fits.js';
import { check, DEFAULT_LIMITS, execute, type Limits } from './sandbox.js';

// Programs are the glue between steps: small pieces of agent-written JavaScript
// with JSON Schemas for their input and output. They live in the agent's home
// and become capabilities, so plans and components use them like definitions.

/** Programs appear in the catalog under this prefix, e.g. `home.minutes`. */
export const HOME = 'home';

/** A program's own name, without the prefix. */
export const PROGRAM_NAME = /^[A-Za-z][\w-]{0,63}$/;

export type Program = {
  name: string;
  description: string;
  /** JSON Schema of its input. */
  input: JsonSchema;
  /** JSON Schema of its output. Checked on every run. */
  output: JsonSchema;
  /** JavaScript that defines `function run(input)`. */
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

/** Turns a JSON Schema into a Zod schema the dispatcher can validate with, or explains why it can't. */
export function toZod(schema: JsonSchema, which: 'input' | 'output'): z.ZodType {
  if (JSON.stringify(schema).includes('"$ref"')) {
    throw new Error(`The ${which} schema can't use $ref. Write the type out in full.`);
  }
  try {
    return z.fromJSONSchema(schema as z.core.JSONSchema.JSONSchema);
  } catch (err) {
    throw new Error(`The ${which} schema isn't a JSON Schema this host supports: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The capability a program runs as. Its effect is always `none`, and nothing can leave through it. */
export function toCapability(program: Program, limits: Limits = DEFAULT_LIMITS): Capability {
  return request({
    description: program.description,
    tags: ['program'],
    effect: 'none',
    external: false,
    labels: program.labels,
    input: toZod(program.input, 'input'),
    output: toZod(program.output, 'output'),
    // The dispatcher parses the input before and the output after.
    binding: (_, input) => execute(program.source, input, limits),
  });
}

/**
 * Checks a program before it is saved: its name, both schemas, and that the
 * source loads and defines `run`. Gives every problem found.
 */
export async function validateProgram(program: Program, limits: Limits = DEFAULT_LIMITS): Promise<string[]> {
  const errors: string[] = [];
  if (!PROGRAM_NAME.test(program.name)) {
    errors.push(`name: use letters, digits, "_" and "-", starting with a letter, at most 64 characters.`);
  }
  for (const which of ['input', 'output'] as const) {
    try {
      const schema = toZod(program[which], which);
      // The same conversion `compile` will do, so a schema that passes here can be fit-checked.
      z.toJSONSchema(schema, { io: which, reused: 'inline' });
    } catch (err) {
      errors.push(`${which}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    await check(program.source, limits);
  } catch (err) {
    errors.push(`source: ${err instanceof Error ? err.message : String(err)}`);
  }
  return errors;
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
