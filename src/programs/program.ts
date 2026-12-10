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

/** Keywords whose value is one schema. */
const SCHEMA_KEYWORDS = ['items', 'not', 'contains', 'propertyNames', 'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties'];
/** Keywords whose value is a list of schemas. */
const LIST_KEYWORDS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];
/** Keywords whose value maps names to schemas. */
const MAP_KEYWORDS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];

const isSchema = (value: unknown) => typeof value === 'boolean' || (typeof value === 'object' && value !== null && !Array.isArray(value));

/**
 * Finds the first place a schema is expected but something else is there, and
 * says how to fix it. Models often put a keyword like `minItems` among the
 * properties instead of on the array.
 */
function malformed(schema: unknown, path: string): string | undefined {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const at = (key: string) => (path ? `${path}.${key}` : key);
  const show = (value: unknown) => JSON.stringify(value) ?? String(value);

  for (const [keyword, value] of Object.entries(schema)) {
    if (MAP_KEYWORDS.includes(keyword)) {
      if (!isSchema(value) || typeof value === 'boolean') return `${at(keyword)} must be an object of schemas.`;
      for (const [key, entry] of Object.entries(value as object)) {
        if (!isSchema(entry)) {
          const hint = MISPLACED.has(key) ? ` Put ${key} on the ${MISPLACED.get(key)} itself.` : '';
          return `${at(`${keyword}.${key}`)} is ${show(entry)}, but each entry under ${keyword} must be a schema.${hint}`;
        }
        const problem = malformed(entry, at(`${keyword}.${key}`));
        if (problem) return problem;
      }
    } else if (LIST_KEYWORDS.includes(keyword)) {
      if (!Array.isArray(value)) return `${at(keyword)} must be a list of schemas.`;
      for (const [i, entry] of value.entries()) {
        if (!isSchema(entry)) return `${at(`${keyword}[${i}]`)} is ${show(entry)}, but each entry of ${keyword} must be a schema.`;
        const problem = malformed(entry, at(`${keyword}[${i}]`));
        if (problem) return problem;
      }
    } else if (SCHEMA_KEYWORDS.includes(keyword) || keyword === 'additionalProperties') {
      if (!isSchema(value)) return `${at(keyword)} is ${show(value)}, but it must be a schema (an object or a boolean).`;
      const problem = malformed(value, at(keyword));
      if (problem) return problem;
    }
  }
  return undefined;
}

/** Keywords that belong on a schema of this type, for the hint when one turns up among properties. */
const MISPLACED = new Map<string, string>([
  ...['minItems', 'maxItems', 'uniqueItems'].map((k) => [k, 'array'] as [string, string]),
  ...['minLength', 'maxLength', 'pattern', 'format'].map((k) => [k, 'string'] as [string, string]),
  ...['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'].map((k) => [k, 'number'] as [string, string]),
  ...['required', 'additionalProperties', 'minProperties', 'maxProperties'].map((k) => [k, 'object'] as [string, string]),
  ...['type', 'enum', 'const', 'description'].map((k) => [k, 'schema'] as [string, string]),
]);

/**
 * Fixes the one mistake models make most: `required` written as an entry of
 * `properties`. Wherever `properties.required` is a list of strings rather
 * than a schema, it moves to that object's own `required`. Nothing else is
 * loosened. Gives the fixed schema and the paths it moved.
 */
export function hoistRequired(schema: JsonSchema): { schema: JsonSchema; moved: string[] } {
  const moved: string[] = [];
  const fix = (node: unknown, path: string): unknown => {
    if (typeof node !== 'object' || node === null) return node;
    if (Array.isArray(node)) return node;
    const at = (key: string) => (path ? `${path}.${key}` : key);
    const out: Record<string, unknown> = {};
    for (const [keyword, value] of Object.entries(node)) {
      if (MAP_KEYWORDS.includes(keyword) && isSchema(value) && typeof value === 'object') {
        out[keyword] = Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, fix(v, at(`${keyword}.${k}`))]));
      } else if (LIST_KEYWORDS.includes(keyword) && Array.isArray(value)) {
        out[keyword] = value.map((v, i) => fix(v, at(`${keyword}[${i}]`)));
      } else if (SCHEMA_KEYWORDS.includes(keyword) || keyword === 'additionalProperties') {
        out[keyword] = fix(value, at(keyword));
      } else {
        out[keyword] = value;
      }
    }
    const properties = out.properties as Record<string, unknown> | undefined;
    const misplaced = properties?.required;
    if (Array.isArray(misplaced) && misplaced.every((name) => typeof name === 'string')) {
      const { required: _, ...rest } = properties!;
      out.properties = rest;
      const own = Array.isArray(out.required) ? (out.required as unknown[]) : [];
      out.required = [...new Set([...own, ...misplaced])];
      moved.push(at('properties.required'));
    }
    return out;
  };
  return { schema: fix(schema, '') as JsonSchema, moved };
}

/**
 * Turns a JSON Schema into a Zod schema the dispatcher can validate with, or
 * explains why it can't. Messages are for the model, which wrote the schema.
 */
export function toZod(schema: JsonSchema): z.ZodType {
  if (JSON.stringify(schema).includes('"$ref"')) throw new Error(`it can't use $ref. Write the type out in full.`);
  const problem = malformed(schema, '');
  if (problem) throw new Error(problem);
  try {
    return z.fromJSONSchema(schema as z.core.JSONSchema.JSONSchema);
  } catch (err) {
    throw new Error(`isn't a JSON Schema we can read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The capability a program runs as. Its effect is always `none`, and nothing can leave through it. */
export function toCapability(program: Program, limits: Limits = DEFAULT_LIMITS): Capability {
  const outputSchema = toZod(program.output);
  return request({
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
      const schema = toZod(program[which]);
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
