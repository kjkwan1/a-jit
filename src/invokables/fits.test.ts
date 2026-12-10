import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { misfit } from './fits.js';

/** Whether the output of `given` fits the input of `wanted`, the way capabilities describe them. */
const check = (given: z.ZodType, wanted: z.ZodType) =>
  misfit(
    z.toJSONSchema(given, { io: 'output', reused: 'inline' }),
    z.toJSONSchema(wanted, { io: 'input', reused: 'inline' }),
  );

const Node = z.object({ name: z.string(), get children() { return z.array(Node); } });
const Other = z.object({ name: z.number(), get children() { return z.array(Other); } });

const fitting: [string, z.ZodType, z.ZodType][] = [
  ['anything fits unknown', z.string(), z.unknown()],
  ['descriptions are ignored', z.object({ a: z.string().describe('x') }), z.object({ a: z.string().describe('y') })],
  ['an integer is a number', z.int(), z.number()],
  ['a narrower range', z.number().min(5).max(10), z.number().min(0).max(60)],
  ['exclusive inside inclusive', z.number().gt(0).lt(10), z.number().min(0).max(10)],
  ['literals inside a range', z.union([z.literal(5), z.literal(15)]), z.number().max(60)],
  ['literals inside an enum', z.enum(['a', 'b']), z.enum(['a', 'b', 'c'])],
  ['an enum is a string', z.enum(['a', 'b']), z.string()],
  ['one branch of a union', z.string(), z.union([z.number(), z.string()])],
  ['every branch of a union', z.union([z.literal('a'), z.literal('b')]), z.string()],
  ['a value for a nullable', z.number(), z.number().nullable()],
  ['extra keys are dropped', z.object({ a: z.number(), b: z.string() }), z.object({ a: z.number() })],
  ['missing optional key', z.object({ a: z.number() }), z.object({ a: z.number(), b: z.string().optional() })],
  ['missing key with a default', z.object({}), z.object({ a: z.number().default(1) })],
  ['an object as a record', z.object({ a: z.number() }), z.record(z.string(), z.number())],
  ['shorter lists', z.array(z.string()).max(3), z.array(z.string()).max(5)],
  ['the same format', z.object({ a: z.email() }), z.object({ a: z.email(), b: z.string().optional() })],
  ['the same recursive schema', Node, Node],
];

const misfitting: [string, z.ZodType, z.ZodType, RegExp][] = [
  ['another type', z.string(), z.number(), /expected number, got string/],
  ['a number that might not be whole', z.number(), z.int(), /expected integer/],
  ['no upper limit', z.object({ duration: z.number().min(1) }), z.object({ duration: z.number().min(1).max(60) }), /^duration: must be from 1 to 60, but it gives at least 1$/],
  ['inclusive at an exclusive limit', z.number().min(0), z.number().gt(0), /must be more than 0, but it gives at least 0/],
  ['a literal out of range', z.literal(61), z.number().max(60), /must be at most 60, but it gives 61/],
  ['a string that might not be listed', z.string(), z.enum(['a']), /must be one of \["a"\]/],
  ['a nullable for a value', z.number().nullable(), z.number(), /expected number, got null/],
  ['a missing key', z.object({ a: z.number() }), z.object({ b: z.number() }), /^b: is missing/],
  ['a key that may be missing', z.object({ a: z.number().optional() }), z.object({ a: z.number() }), /^a: may be missing/],
  ['a key inside a list', z.array(z.object({ a: z.string() })), z.array(z.object({ a: z.number() })), /^\[\]\.a: expected number/],
  ['extra keys for a strict object', z.object({ a: z.number(), b: z.number() }), z.strictObject({ a: z.number() }), /^b: isn't accepted/],
  ['unknown keys for a strict object', z.looseObject({ a: z.number() }), z.strictObject({ a: z.number() }), /^\*: /],
  ['a hidden key of another type', z.looseObject({}), z.object({ a: z.number().optional() }), /^a: /],
  ['a record of another type', z.record(z.string(), z.string()), z.record(z.string(), z.number()), /expected number/],
  ['a possibly empty list', z.array(z.string()), z.array(z.string()).min(1), /needs at least 1 items, but it gives any number of items/],
  ['a list that may be too short', z.array(z.string()).min(1).max(3), z.array(z.string()).min(3), /needs at least 3 items, but it gives 1 to 3 items/],
  ['a string that may be too long', z.string(), z.string().max(5), /needs at most 5 characters, but it gives any number of characters/],
  ['a string without the format', z.string(), z.email(), /needs the same/],
  ['a possibly uneven number', z.number(), z.number().multipleOf(2), /needs the same multipleOf/],
  ['another tuple', z.tuple([z.string()]), z.tuple([z.number()]), /needs the same prefixItems/],
  ['something unknown', z.unknown(), z.string(), /got something unknown/],
  ['another recursive schema', Node, Other, /recursive/],
];

test('accepts what always fits', () => {
  for (const [name, given, wanted] of fitting) assert.equal(check(given, wanted), undefined, name);
});

test('rejects what might not fit, and says where', () => {
  for (const [name, given, wanted, message] of misfitting) assert.match(check(given, wanted) ?? 'fits', message, name);
});
