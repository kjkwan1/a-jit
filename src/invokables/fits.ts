import { isDeepStrictEqual } from 'node:util';

export type JsonSchema = { readonly [keyword: string]: unknown };

/** Keywords that describe a schema without restricting it. */
const ANNOTATIONS = new Set(['$schema', '$comment', 'id', '$id', 'title', 'description', 'default', 'examples', 'deprecated']);

/** Lower and upper limits, by the type they apply to. */
const LIMITS = { string: ['minLength', 'maxLength'], array: ['minItems', 'maxItems'] } as const;

/** Recursive schemas are only meaningful next to their own definitions, so they can't be moved or taken apart. */
export const isRecursive = (schema: JsonSchema) => JSON.stringify(schema).includes('"$ref"');

/** Zod marks a plain object closed as an output but not as an input. A closed one always fits an open one. */
const opened = (schema: JsonSchema): JsonSchema =>
  JSON.parse(JSON.stringify(schema, (key, value) => (key === 'additionalProperties' && value === false ? undefined : value)));

const num = (value: unknown, missing: number) => (typeof value === 'number' ? value : missing);

const strip = (schema: unknown): JsonSchema =>
  typeof schema === 'object' && schema !== null
    ? Object.fromEntries(Object.entries(schema).filter(([keyword]) => !ANNOTATIONS.has(keyword)))
    : schema === false
      ? { not: {} }
      : {};

/** The values of an `enum` or `const`, if the schema has one. */
const literals = (schema: JsonSchema): unknown[] | undefined =>
  Array.isArray(schema.enum) ? schema.enum : 'const' in schema ? [schema.const] : undefined;

/** The alternatives of a union, which Zod may also write as a list of types. */
const branches = (schema: JsonSchema): unknown[] | undefined =>
  Array.isArray(schema.type)
    ? schema.type.map((type) => ({ ...schema, type }))
    : ((schema.anyOf ?? schema.oneOf) as unknown[] | undefined);

/**
 * Checks that every value allowed by `given` is allowed by `wanted`. Returns
 * what doesn't fit, or undefined if it all does.
 *
 * Strict: anything it can't prove is a problem. A plain number doesn't fit an
 * input that stops at 60, so the mistake shows up when a plan is written, not
 * when some later value happens to be 61.
 */
export function misfit(given: JsonSchema, wanted: JsonSchema): string | undefined {
  if (isRecursive(given) || isRecursive(wanted)) {
    const want = strip(wanted);
    return isDeepStrictEqual(strip(given), want) || isDeepStrictEqual(strip(opened(given)), want)
      ? undefined
      : 'recursive schemas must be identical';
  }
  return compare(given, wanted, '');
}

function compare(rawGiven: unknown, rawWanted: unknown, path: string): string | undefined {
  const given = strip(rawGiven);
  const wanted = strip(rawWanted);
  const problem = (message: string) => (path ? `${path}: ${message}` : message);

  if (isDeepStrictEqual(given, wanted) || Object.keys(wanted).length === 0) return undefined;

  // Unions and intersections. Zod never puts other keywords next to these.
  const givenBranches = branches(given);
  if (givenBranches) return first(givenBranches, (branch) => compare(branch, wanted, path));
  if (Array.isArray(wanted.allOf)) return first(wanted.allOf, (part) => compare(given, part, path));
  const wantedBranches = branches(wanted);
  if (wantedBranches) {
    return wantedBranches.some((branch) => !compare(given, branch, path)) ? undefined : problem('fits none of the accepted types');
  }
  if (Array.isArray(given.allOf)) {
    return given.allOf.some((part) => !compare(part, wanted, path)) ? undefined : problem("can't tell that it fits");
  }

  const accepted = literals(wanted);
  const values = literals(given);
  if (accepted) {
    return values?.every((value) => accepted.some((a) => isDeepStrictEqual(a, value)))
      ? undefined
      : problem(`must be one of ${JSON.stringify(accepted)}`);
  }

  if (given.type !== wanted.type && !(given.type === 'integer' && wanted.type === 'number')) {
    return problem(`expected ${wanted.type ?? 'another type'}, got ${given.type ?? 'something unknown'}`);
  }

  // Each check removes the keywords it has dealt with.
  const rest = new Set(Object.keys(wanted));
  rest.delete('type');

  if (wanted.type === 'number' || wanted.type === 'integer') {
    for (const keyword of ['minimum', 'exclusiveMinimum', 'maximum', 'exclusiveMaximum']) rest.delete(keyword);
    const limits = values?.every((v) => typeof v === 'number')
      ? { minimum: Math.min(...(values as number[])), maximum: Math.max(...(values as number[])) }
      : given;
    const limit = lowerProblem(limits, wanted) ?? upperProblem(limits, wanted);
    // Both sides, so a whole mismatch can be fixed at once rather than one limit at a time.
    if (limit) return problem(`must be ${numberRange(wanted)}, but it gives ${numberRange(limits)}`);
  }
  if (wanted.type === 'string' || wanted.type === 'array') {
    const [min, max] = LIMITS[wanted.type];
    rest.delete(min);
    rest.delete(max);
    if (num(given[min], 0) < num(wanted[min], 0) || num(given[max], Infinity) > num(wanted[max], Infinity)) {
      const unit = wanted.type === 'array' ? 'items' : 'characters';
      return problem(`needs ${countRange(wanted, min, max, unit)}, but it gives ${countRange(given, min, max, unit)}`);
    }
  }
  if (wanted.type === 'array' && !wanted.prefixItems && !given.prefixItems) {
    rest.delete('items');
    const items = compare(given.items, wanted.items, `${path}[]`);
    if (items) return items;
  }
  if (wanted.type === 'object') {
    for (const keyword of ['properties', 'required', 'additionalProperties']) rest.delete(keyword);
    // JSON keys are always strings.
    if (isDeepStrictEqual(strip(wanted.propertyNames), { type: 'string' })) rest.delete('propertyNames');
    const object = compareObjects(given, wanted, path);
    if (object) return object;
  }

  const unproven = [...rest].find((keyword) => !isDeepStrictEqual(given[keyword], wanted[keyword]));
  return unproven && problem(`needs the same ${unproven}`);
}

/** A range in words, e.g. "from 1 to 60", "at least 1" or "any number". */
function numberRange(schema: JsonSchema): string {
  const low =
    typeof schema.exclusiveMinimum === 'number' && schema.exclusiveMinimum >= num(schema.minimum, -Infinity)
      ? `more than ${schema.exclusiveMinimum}`
      : typeof schema.minimum === 'number' ? `at least ${schema.minimum}` : undefined;
  const high =
    typeof schema.exclusiveMaximum === 'number' && schema.exclusiveMaximum <= num(schema.maximum, Infinity)
      ? `less than ${schema.exclusiveMaximum}`
      : typeof schema.maximum === 'number' ? `at most ${schema.maximum}` : undefined;
  if (typeof schema.minimum === 'number' && typeof schema.maximum === 'number' && low?.startsWith('at') && high?.startsWith('at')) {
    return schema.minimum === schema.maximum ? `${schema.minimum}` : `from ${schema.minimum} to ${schema.maximum}`;
  }
  return [low, high].filter(Boolean).join(' and ') || 'any number';
}

/** A length in words, e.g. "1 to 3 items", "at least 3 items" or "any number of items". */
function countRange(schema: JsonSchema, minKey: string, maxKey: string, unit: string): string {
  const min = num(schema[minKey], 0);
  const max = num(schema[maxKey], Infinity);
  if (min === max) return `exactly ${min} ${unit}`;
  if (max === Infinity) return min ? `at least ${min} ${unit}` : `any number of ${unit}`;
  return min ? `${min} to ${max} ${unit}` : `at most ${max} ${unit}`;
}

function lowerProblem(given: JsonSchema, wanted: JsonSchema): string | undefined {
  const inclusive = num(given.minimum, -Infinity);
  const exclusive = num(given.exclusiveMinimum, -Infinity);
  const { minimum, exclusiveMinimum } = wanted;
  if (typeof minimum === 'number' && Math.max(inclusive, exclusive) < minimum) return `must be at least ${minimum}`;
  if (typeof exclusiveMinimum === 'number' && !(inclusive > exclusiveMinimum || exclusive >= exclusiveMinimum)) {
    return `must be more than ${exclusiveMinimum}`;
  }
  return undefined;
}

function upperProblem(given: JsonSchema, wanted: JsonSchema): string | undefined {
  const inclusive = num(given.maximum, Infinity);
  const exclusive = num(given.exclusiveMaximum, Infinity);
  const { maximum, exclusiveMaximum } = wanted;
  if (typeof maximum === 'number' && Math.min(inclusive, exclusive) > maximum) return `must be at most ${maximum}`;
  if (typeof exclusiveMaximum === 'number' && !(inclusive < exclusiveMaximum || exclusive <= exclusiveMaximum)) {
    return `must be less than ${exclusiveMaximum}`;
  }
  return undefined;
}

function compareObjects(given: JsonSchema, wanted: JsonSchema, path: string): string | undefined {
  const givenProps = new Map(Object.entries((given.properties ?? {}) as object));
  const wantedProps = new Map(Object.entries((wanted.properties ?? {}) as object));
  const always = new Set((given.required ?? []) as string[]);
  const needed = new Set((wanted.required ?? []) as string[]);
  const at = (key: string) => (path ? `${path}.${key}` : key);
  // What `given` may hold under keys it doesn't list. `false` means nothing.
  const extra = given.additionalProperties ?? {};

  for (const [key, schema] of wantedProps) {
    if (needed.has(key) && !always.has(key)) {
      return `${at(key)}: ${givenProps.has(key) ? 'may be missing' : 'is missing'}`;
    }
    const source = givenProps.has(key) ? givenProps.get(key) : extra;
    const problem = source === false ? undefined : compare(source, schema, at(key));
    if (problem) return problem;
  }

  // Keys `wanted` doesn't list. Plain z.object() drops them, so anything goes.
  const others = wanted.additionalProperties ?? {};
  for (const [key, schema] of givenProps) {
    if (wantedProps.has(key)) continue;
    const problem = others === false ? `${at(key)}: isn't accepted` : compare(schema, others, at(key));
    if (problem) return problem;
  }
  return extra === false ? undefined : compare(extra, others, at('*'));
}

/** The first problem `check` finds, if any. */
const first = (items: unknown[], check: (item: unknown) => string | undefined): string | undefined => {
  for (const item of items) {
    const problem = check(item);
    if (problem) return problem;
  }
  return undefined;
};
