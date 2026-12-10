import vm from "node:vm";
import { z } from "zod";
import { CAPABILITY_NAME } from "../../src/capabilities/catalog.js";
import { request, type Capability } from "../../src/capabilities/define.js";

// A stand-in for the agent's programs (src/programs, being built alongside this
// harness). It matches that work's tool contract: the same arguments, the
// "home." prefix, `function run(input)`, and errors prefixed with the field.
// Swap `submitProgram` for the real store once it lands; nothing else here
// depends on how programs run.
//
// node:vm is not a security boundary. That's acceptable here because programs
// only ever run on fixtures, on the machine of the person running the eval.

export const PROGRAM_PREFIX = "home.";
const RUN_TIMEOUT_MS = 1000;

type JsonSchema = Record<string, unknown>;

export const ProgramArgs = z.object({
  name: z.string().describe('Short name, such as "minutes_from_humidity". Plans use it as "home.<name>".'),
  description: z.string().describe("What it computes, in one sentence."),
  input: z.record(z.string(), z.unknown()).describe("JSON Schema of the value it takes."),
  output: z.record(z.string(), z.unknown()).describe("JSON Schema of the value it gives. Narrow it so it fits the next step."),
  source: z
    .string()
    .describe("JavaScript that defines `function run(input)` and returns plain JSON. No imports, Date, Math.random or Promise."),
});
export type ProgramArgs = z.infer<typeof ProgramArgs>;

export type Submitted = { ok: true; name: string; capability: Capability } | { ok: false; errors: string[] };

const PRELUDE = "delete globalThis.Date; delete globalThis.Promise; Math.random = undefined;";

const isObject = (v: unknown): v is JsonSchema => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Finds what isn't a schema where one must be, in words, before Zod walks it
 * and fails with a TypeError. Models often put minItems inside "properties".
 */
/** Which kind of schema a keyword belongs on, for when it's misplaced inside "properties". Matches src/programs. */
const HINTS: [string[], string][] = [
  [["minItems", "maxItems", "uniqueItems"], "array"],
  [["minLength", "maxLength", "pattern", "format"], "string"],
  [["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"], "number"],
  [["required", "additionalProperties", "minProperties", "maxProperties"], "object"],
  [["type", "enum", "const", "description"], "schema"],
];

export function schemaProblem(schema: unknown, at = ""): string | undefined {
  const where = (key: string) => (at ? `${at}.${key}` : key);
  if (typeof schema === "boolean") return undefined;
  if (!isObject(schema)) return `${at || "The schema"} is ${JSON.stringify(schema)}, but it must be a schema (an object).`;
  if (schema.properties !== undefined) {
    if (!isObject(schema.properties)) return `${where("properties")} must be an object of schemas.`;
    for (const [key, value] of Object.entries(schema.properties)) {
      if (!isObject(value) && typeof value !== "boolean") {
        const owner = HINTS.find(([keys]) => keys.includes(key))?.[1];
        const hint = owner ? ` Put ${key} on the ${owner}${owner === "schema" ? "" : " itself"}.` : "";
        return `${where(`properties.${key}`)} is ${JSON.stringify(value)}, but each entry under properties must be a schema.${hint}`;
      }
      const problem = schemaProblem(value, where(`properties.${key}`));
      if (problem) return problem;
    }
  }
  for (const key of ["items", "additionalProperties", "not"]) {
    if (schema[key] !== undefined) {
      const problem = schemaProblem(schema[key], where(key));
      if (problem) return problem;
    }
  }
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    const list = schema[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `${where(key)} must be a list of schemas.`;
    for (const [i, entry] of list.entries()) {
      const problem = schemaProblem(entry, where(`${key}[${i}]`));
      if (problem) return problem;
    }
  }
  if (schema.required !== undefined && !(Array.isArray(schema.required) && schema.required.every((r) => typeof r === "string"))) {
    return `${where("required")} must be a list of property names.`;
  }
  return undefined;
}

/**
 * Moves a list of names written as properties.required up to the object's own
 * required, at any depth. A list can't be a property's schema, so this is
 * unambiguous, and models write it often. Matches src/programs.
 */
export function hoistRequired(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(hoistRequired);
  if (!isObject(schema)) return schema;
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, hoistRequired(v)]));
  const props = out.properties;
  if (isObject(props) && Array.isArray(props.required) && props.required.every((r) => typeof r === "string")) {
    const { required, ...rest } = props;
    const existing = Array.isArray(out.required) ? (out.required as string[]) : [];
    out.properties = rest;
    out.required = [...new Set([...existing, ...(required as string[])])];
  }
  return out;
}

function toZod(field: "input" | "output", raw: JsonSchema, errors: string[]): z.ZodType | undefined {
  const schema = hoistRequired(raw) as JsonSchema;
  if (JSON.stringify(schema).includes('"$ref"')) {
    errors.push(`${field}: it can't use $ref. Write the type out in full.`);
    return undefined;
  }
  const problem = schemaProblem(schema);
  if (problem) {
    errors.push(`${field}: ${problem}`);
    return undefined;
  }
  try {
    const converted = z.fromJSONSchema(schema);
    z.toJSONSchema(converted, { io: field, reused: "inline" });
    return converted;
  } catch (err) {
    errors.push(`${field}: isn't a JSON Schema we can read: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** Runs a program's source once, on one input. Throws in words for the agent. */
export function runProgram(source: string, input: unknown): unknown {
  const context = vm.createContext({ __input: JSON.stringify(input) ?? "null" }, { codeGeneration: { strings: false, wasm: false } });
  let out: unknown;
  try {
    out = new vm.Script(`${PRELUDE}\n${source}\n;JSON.stringify(run(JSON.parse(__input)))`).runInContext(context, {
      timeout: RUN_TIMEOUT_MS,
    });
  } catch (err) {
    const e = err as { name?: string; message?: string; code?: string };
    if (e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new Error("It took too long and was stopped.");
    throw new Error(`It threw ${e.name ?? "Error"}: ${e.message ?? String(err)}`);
  }
  if (typeof out !== "string") throw new Error("It returned nothing that can be sent as JSON.");
  return JSON.parse(out);
}

/** Checks a program the way submit_program does, and gives it as a definition plans can use. */
export function submitProgram(args: ProgramArgs, taken: (name: string) => boolean): Submitted {
  const errors: string[] = [];
  const name = PROGRAM_PREFIX + args.name.replace(/^home\./, "");
  if (!CAPABILITY_NAME.test(name)) errors.push('name: Use letters, digits, "_" and "-", separated by single dots.');
  else if (taken(name)) errors.push(`name: "${name}" is already a definition.`);

  const input = toZod("input", args.input, errors);
  const output = toZod("output", args.output, errors);

  try {
    const defined = new vm.Script(`${PRELUDE}\n${args.source}\n;typeof run === "function"`).runInContext(
      vm.createContext({}, { codeGeneration: { strings: false, wasm: false } }),
      { timeout: RUN_TIMEOUT_MS },
    );
    if (defined !== true) errors.push('source: The source must define a function named "run" that takes the input.');
  } catch (err) {
    const e = err as { name?: string; message?: string };
    errors.push(`source: The source doesn't load: ${e.name ?? "Error"}: ${e.message ?? String(err)}`);
  }

  if (errors.length || !input || !output) return { ok: false, errors };
  const { source } = args;
  return {
    ok: true,
    name,
    capability: request({
      description: args.description,
      effect: "none",
      external: false,
      input,
      output,
      binding: (_opts, value: unknown) => runProgram(source, value) as never,
    }),
  };
}
