import type { JsonSchema } from '../invokables/fits.js';

// Prints a JSON Schema as Zod source, for when a schema's own source can't be
// read (it's imported, or built at run time) and for shapes the host makes
// itself, such as the output of `all`. The model reads only Zod, whatever the
// schema came from.

const str = (value: unknown) => JSON.stringify(value);
const KEY = /^[A-Za-z_$][\w$]*$/;
const key = (name: string) => (KEY.test(name) ? name : str(name));

function withDescription(text: string, schema: JsonSchema): string {
  return typeof schema.description === 'string' ? `${text}.describe(${str(schema.description)})` : text;
}

function number(schema: JsonSchema, base: string): string {
  let text = base;
  if (typeof schema.minimum === 'number') text += `.min(${schema.minimum})`;
  if (typeof schema.exclusiveMinimum === 'number') text += `.gt(${schema.exclusiveMinimum})`;
  if (typeof schema.maximum === 'number') text += `.max(${schema.maximum})`;
  if (typeof schema.exclusiveMaximum === 'number') text += `.lt(${schema.exclusiveMaximum})`;
  if (typeof schema.multipleOf === 'number') text += `.multipleOf(${schema.multipleOf})`;
  return text;
}

function lengths(schema: JsonSchema, text: string, min: string, max: string): string {
  if (typeof schema[min] === 'number' && schema[min] === schema[max]) return `${text}.length(${schema[min]})`;
  if (typeof schema[min] === 'number') text += `.min(${schema[min]})`;
  if (typeof schema[max] === 'number') text += `.max(${schema[max]})`;
  return text;
}

function body(schema: JsonSchema | boolean | undefined, indent: string): string {
  if (schema === undefined || schema === true) return 'z.unknown()';
  if (schema === false) return 'z.never()';
  const inner = indent + '  ';
  if (Array.isArray(schema.enum)) {
    return schema.enum.every((v) => typeof v === 'string') ? `z.enum(${str(schema.enum)})` : `z.union([${schema.enum.map((v) => `z.literal(${str(v)})`).join(', ')}])`;
  }
  if ('const' in schema) return `z.literal(${str(schema.const)})`;
  const branches = (schema.anyOf ?? schema.oneOf) as JsonSchema[] | undefined;
  if (Array.isArray(branches)) {
    const nonNull = branches.filter((b) => b.type !== 'null');
    if (nonNull.length === 1 && branches.length === 2) return `${print(nonNull[0]!, indent)}.nullable()`;
    return `z.union([${branches.map((b) => print(b, indent)).join(', ')}])`;
  }
  if (Array.isArray(schema.allOf)) return (schema.allOf as JsonSchema[]).map((s) => print(s, indent)).reduce((a, b) => `z.intersection(${a}, ${b})`);
  if (Array.isArray(schema.type)) {
    return `z.union([${schema.type.map((type) => print({ ...schema, type, description: undefined }, indent)).join(', ')}])`;
  }
  switch (schema.type) {
    case 'string': {
      let text = lengths(schema, 'z.string()', 'minLength', 'maxLength');
      if (typeof schema.pattern === 'string') text += `.regex(/${schema.pattern}/)`;
      return text;
    }
    case 'integer':
      return number(schema, 'z.number().int()');
    case 'number':
      return number(schema, 'z.number()');
    case 'boolean':
      return 'z.boolean()';
    case 'null':
      return 'z.null()';
    case 'array':
      if (Array.isArray(schema.prefixItems)) return `z.tuple([${(schema.prefixItems as JsonSchema[]).map((s) => print(s, indent)).join(', ')}])`;
      return lengths(schema, `z.array(${print(schema.items as JsonSchema, indent)})`, 'minItems', 'maxItems');
    case 'object': {
      const properties = Object.entries((schema.properties ?? {}) as Record<string, JsonSchema>);
      const required = new Set((schema.required ?? []) as string[]);
      const extra = schema.additionalProperties;
      if (!properties.length && extra !== undefined && extra !== false) return `z.record(z.string(), ${print(extra as JsonSchema, indent)})`;
      const fields = properties.map(([name, s]) => `${inner}${key(name)}: ${print(s, inner)}${required.has(name) ? '' : '.optional()'},`);
      const object = fields.length ? `z.object({\n${fields.join('\n')}\n${indent}})` : 'z.object({})';
      if (extra === undefined || extra === false) return object;
      return extra === true ? `${object}.passthrough()` : `${object}.catchall(${print(extra as JsonSchema, indent)})`;
    }
    default:
      return 'z.unknown()';
  }
}

/** Zod source that accepts what `schema` accepts, as near as Zod can say it. */
export function print(schema: JsonSchema, indent = ''): string {
  return withDescription(body(schema, indent), schema);
}
