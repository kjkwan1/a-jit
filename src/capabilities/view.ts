import { z } from 'zod';
import { print } from '../schemas/print.js';
import type { SchemaText } from '../schemas/source.js';
import type { Capability } from './define.js';
import type { Catalog } from './catalog.js';

// What the model sees of the capabilities: serializable descriptions.

type JsonSchema = Record<string, unknown>;

export type CapabilityView = Pick<Capability, 'kind' | 'description' | 'effect' | 'tags'> & {
  /** What contracts call the capability, e.g. `weather.hourly`. */
  name: string;
  /** For fit checking. The model never sees these. */
  inputSchema?: JsonSchema | undefined;
  outputSchema?: JsonSchema | undefined;
  /** Zod source, as written in the definition or printed from the schema. What the model sees. */
  input?: SchemaText | undefined;
  output?: SchemaText | undefined;
};

/** Throws if a schema has no JSON Schema form, e.g. `z.date()`. The loader reports that as a load error. */
export const toView = (name: string, capability: Capability): CapabilityView => {
  const inputSchema = capability.input ? z.toJSONSchema(capability.input, { io: 'input', reused: 'inline' }) : undefined;
  const outputSchema = capability.output ? z.toJSONSchema(capability.output, { io: 'output', reused: 'inline' }) : undefined;
  return {
    name,
    kind: capability.kind,
    description: capability.description,
    effect: capability.effect,
    tags: capability.tags,
    inputSchema,
    outputSchema,
    input: inputSchema && (capability.schemaSource?.input ?? { helpers: [], expression: print(inputSchema) }),
    output: outputSchema && (capability.schemaSource?.output ?? { helpers: [], expression: print(outputSchema) }),
  };
};

export const toViews = (capabilities: Catalog): CapabilityView[] =>
  [...capabilities].map(([name, capability]) => toView(name, capability));

/**
 * Schemas as the module a program would declare them in: helpers first, then
 * `const input = ...` and `const output = ...`. A side that's absent says so.
 */
export const schemaModule = (sides: { input?: SchemaText | undefined; output?: SchemaText | undefined }): string => {
  const helpers = [...new Set([...(sides.input?.helpers ?? []), ...(sides.output?.helpers ?? [])])];
  return [
    ...helpers,
    sides.input ? `const input = ${sides.input.expression};` : '// input: none, it takes no input',
    sides.output ? `const output = ${sides.output.expression};` : '// output: none, it gives nothing',
  ].join('\n');
};

/**
 * One definition as the model reads it: a heading, what it does, and its
 * schemas as Zod source.
 */
export const describeView = (view: CapabilityView): string =>
  [
    `### ${view.name}`,
    view.description,
    `kind: ${view.kind}, effect: ${view.effect}${view.tags.length ? `, tags: ${view.tags.join(', ')}` : ''}`,
    '```ts',
    schemaModule(view),
    '```',
  ].join('\n');
