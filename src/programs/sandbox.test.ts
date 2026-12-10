import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, execute, ProgramError } from './sandbox.js';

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
  assert.deepEqual(await execute(source, {}), Array(8).fill('undefined'));
});

test('keeps no state between runs', async () => {
  const source = `function run() { globalThis.count = (globalThis.count ?? 0) + 1; return count; }`;
  assert.equal(await execute(source, {}), 1);
  assert.equal(await execute(source, {}), 1);
});

test('stops a program that runs too long', async () => {
  await rejects(execute('function run() { while (true) {} }', {}, { timeMs: 50, memoryBytes: 8 << 20, maxJsonLength: 1000 }), 'timed out', /too long/);
  // Also while loading.
  await rejects(check('while (true) {} function run() {}', { timeMs: 50, memoryBytes: 8 << 20, maxJsonLength: 1000 }), 'timed out', /too long/);
});

test('stops a program that uses too much memory', async () => {
  const source = `function run() { const a = []; while (true) a.push({ s: 'x'.repeat(1000) + a.length }); }`;
  await rejects(execute(source, {}, { timeMs: 5000, memoryBytes: 4 << 20, maxJsonLength: 1000 }), 'out of memory', /memory/);
  await rejects(execute('function run() { return run(); }', {}), 'out of memory', /stack/);
});

test('reports errors in the source and in a run', async () => {
  await rejects(check('function run( {'), 'invalid', /doesn't load: SyntaxError/);
  await rejects(check('export default function run() {}'), 'invalid', /doesn't load/);
  await rejects(check('function main() {}'), 'invalid', /function named "run"/);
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
