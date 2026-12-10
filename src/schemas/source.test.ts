import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { print } from './print.js';
import { definitionSchemas, programSchemas } from './source.js';

test('reads a definition’s schemas as written, across lines, with their own indentation', () => {
  const code = `import { z } from "zod";
import { request } from "a-jit";

export default request({
  description: "Water the garden",
  effect: "mutating",
  input: z.object({
    duration: z.number().min(1).max(60).describe("Minutes"),
  }),
  output: z.object({ success: z.boolean() }),
  binding: async () => ({ success: true }),
});`;
  assert.deepEqual(definitionSchemas(code), {
    input: { helpers: [], expression: 'z.object({\n  duration: z.number().min(1).max(60).describe("Minutes"),\n})' },
    output: { helpers: [], expression: 'z.object({ success: z.boolean() })' },
  });
});

test('follows names to their declarations, and shows the helpers a schema uses', () => {
  const code = `import { z } from "zod";
import { stream as defineStream } from "a-jit";
const Unit = z.enum(["c", "f"]);
export const Reading = z.object({ value: z.number(), unit: Unit });
const Output = z.array(Reading).max(10);
const unrelated = z.string();
const definition = defineStream({ description: "x", output: Output as any, binding: async function* () {} });
export default definition;`;
  assert.deepEqual(definitionSchemas(code), {
    output: {
      helpers: ['const Unit = z.enum(["c", "f"]);', 'const Reading = z.object({ value: z.number(), unit: Unit });'],
      expression: 'z.array(Reading).max(10)',
    },
  });
});

test('gives up on a schema that uses something it can’t show, but keeps the other', () => {
  const code = `import { z } from "zod";
import { request } from "a-jit";
import { Shared } from "./_schemas.js";
let mutable = z.string();
export default request({
  description: "x",
  effect: "none",
  input: z.object({ shared: Shared }),
  output: z.object({ m: mutable, ok: z.boolean().refine((v) => v === true || Number.isFinite(1)) }),
  binding: () => ({}),
});`;
  const { input, output } = definitionSchemas(code);
  assert.equal(input, undefined);
  assert.equal(output, undefined);

  const refined = definitionSchemas(code.replace('m: mutable, ', ''));
  assert.equal(refined.output?.expression, 'z.object({ ok: z.boolean().refine((v) => v === true || Number.isFinite(1)) })');
});

test('reads nothing from a file that isn’t a definition, or doesn’t parse', () => {
  assert.deepEqual(definitionSchemas('export default 42;'), {});
  assert.deepEqual(definitionSchemas('export default somethingElse({ input: z.string() });'), {});
  assert.deepEqual(definitionSchemas('export default request({ input: z.string( '), {});
});

test('reads a program’s exported schemas', () => {
  const code = `const Row = z.object({ a: z.string() });
export const input = z.array(Row);
export const output = z.number().int();
export function run(rows) { return rows.length; }`;
  assert.deepEqual(programSchemas(code), {
    input: { helpers: ['const Row = z.object({ a: z.string() });'], expression: 'z.array(Row)' },
    output: { helpers: [], expression: 'z.number().int()' },
  });
});

test('prints JSON Schema as Zod that means the same', () => {
  const schemas = [
    z.object({
      duration: z.number().int().min(1).max(60).describe('Minutes'),
      note: z.string().min(1).max(400).optional(),
      when: z.enum(['now', 'later']),
      level: z.union([z.literal(1), z.literal(2)]),
      maybe: z.number().nullable(),
      tags: z.array(z.string()).length(2),
      extra: z.record(z.string(), z.number()),
      'odd key': z.boolean(),
    }),
    z.array(z.object({ x: z.number().gt(0).lt(1) })).min(1),
  ];
  for (const schema of schemas) {
    for (const io of ['input', 'output'] as const) {
      const json = z.toJSONSchema(schema, { io });
      const printed = print(json);
      const back = new Function('z', `return ${printed};`)(z) as z.ZodType;
      assert.deepEqual(z.toJSONSchema(back, { io }), json, printed);
    }
  }
});
