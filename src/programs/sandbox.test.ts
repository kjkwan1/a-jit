import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describe, execute, ProgramError } from './sandbox.js';

const rejects = (promise: Promise<unknown>, kind: ProgramError['kind'], message: RegExp) =>
  assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ProgramError, String(err));
    assert.equal(err.kind, kind);
    assert.match(err.message, message);
    return true;
  });

test('runs a program on its input and gives plain data', async () => {
  const source = `function run(readings) {
    const avg = readings.reduce((s, r) => s + r.humidity, 0) / readings.length;
    return { duration: Math.round((100 - avg) / 2), seen: new Map([[1, 2]]).size };
  }`;
  assert.deepEqual(await execute(source, [{ humidity: 40 }, { humidity: 60 }]), { duration: 25, seen: 1 });
  assert.equal(await execute('function run() {}', 1), undefined);
  assert.equal(await execute('const run = (x) => x;', null), null);
});

test('has no clock, randomness or host functions', async () => {
  const source = `function run() {
    return [typeof Date, typeof Math.random, typeof require, typeof fetch, typeof process,
            typeof console, typeof setTimeout, typeof globalThis.__input];
  }`;
  assert.deepEqual(await execute(source, {}), ['undefined', 'undefined', 'function', ...Array(5).fill('undefined')]);
  // require is the program's own, and gives nothing but Zod.
  await rejects(execute('export function run() { return require("fs"); }', {}), 'failed', /only import "zod"/);
});

test('keeps no state between runs', async () => {
  const source = `function run() { globalThis.count = (globalThis.count ?? 0) + 1; return count; }`;
  assert.equal(await execute(source, {}), 1);
  assert.equal(await execute(source, {}), 1);
});

test('stops a program that runs too long', async () => {
  await rejects(execute('function run() { while (true) {} }', {}, { timeMs: 50, memoryBytes: 8 << 20, maxJsonLength: 1000 }), 'timed out', /too long/);
  // Also while loading.
  await rejects(describe('while (true) {} function run() {}', { timeMs: 50, memoryBytes: 8 << 20, maxJsonLength: 1000 }), 'timed out', /too long/);
});

test('stops a program that uses too much memory', async () => {
  const source = `function run() { const a = []; while (true) a.push({ s: 'x'.repeat(1000) + a.length }); }`;
  await rejects(execute(source, {}, { timeMs: 5000, memoryBytes: 4 << 20, maxJsonLength: 1000 }), 'out of memory', /memory/);
  await rejects(execute('function run() { return run(); }', {}), 'out of memory', /stack/);
});

test('reports errors in the source and in a run', async () => {
  await rejects(describe('function run( {'), 'invalid', /doesn't load: SyntaxError/);
  await rejects(describe('export default function run() {}'), 'invalid', /input: export it as a Zod schema/);
  await rejects(describe('function main() {}'), 'invalid', /function named "run"/);
  await rejects(describe('import fs from "node:fs"; fs.readFileSync("/etc/passwd"); export function run() {}'), 'invalid', /only import "zod"/);
  await rejects(execute('function run(x) { return x.a.b; }', {}), 'failed', /It threw TypeError/);
  await rejects(execute('function run() { throw new Error("nope"); }', {}), 'failed', /It threw Error: nope/);
  await rejects(execute('async function run() { return 1; }', {}), 'failed', /not a promise/);
  await rejects(execute('function run() { return new Promise(() => {}); }', {}), 'failed', /not a promise/);
  // A run after all of those still works.
  assert.equal(await execute('function run(x) { return x + 1; }', 1), 2);
});

test('caps the size of input and output', async () => {
  const limits = { timeMs: 1000, memoryBytes: 8 << 20, maxJsonLength: 100 };
  await rejects(execute('function run(x) { return 1; }', 'x'.repeat(200), limits), 'failed', /input is larger/);
  await rejects(execute('function run() { return "y".repeat(200); }', {}, limits), 'failed', /output is larger/);
});

test('describes a module: its schemas as JSON Schema, from Zod run in the sandbox', async () => {
  const source = `import { z } from "zod";
  const Reading = z.object({ humidity: z.number() });
  export const input = z.array(Reading);
  export const output = z.object({ minutes: z.number().int().min(1).max(60) });
  export function run(readings: { humidity: number }[]): { minutes: number } { return { minutes: readings.length || 1 }; }`;
  const { input, output } = await describe(source);
  assert.deepEqual((input as any).items.required, ['humidity']);
  assert.deepEqual((output as any).properties.minutes, { type: 'integer', minimum: 1, maximum: 60 });
  // TypeScript and exports work when it runs too, without loading Zod.
  assert.deepEqual(await execute(source, [{ humidity: 1 }, { humidity: 2 }]), { minutes: 2 });
  // Declarations without export, and z without an import, are fine.
  assert.deepEqual(Object.keys(await describe('const input = z.string(); const output = z.string(); function run(s) { return s; }')), ['input', 'output']);
});

test('says what is wrong with schemas it cannot describe', async () => {
  await rejects(describe('export function run() {}'), 'invalid', /input: export it as a Zod schema[\s\S]*output: export it/);
  await rejects(describe('export const input = z.date(); export const output = z.string(); export function run() {}'), 'invalid', /input: it has no JSON form/);
  await rejects(describe('export const input = { type: "object" }; export const output = z.string(); export function run() {}'), 'invalid', /input: export it as a Zod schema/);
});
