import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { programTools } from '../agent/programs.js';
import { executeTool } from '../agent/tool.js';
import { catalog } from '../capabilities/catalog.js';
import { request, type Label } from '../capabilities/define.js';
import type { Approval } from '../capabilities/dispatch.js';
import { compile, type Labelled } from '../invokables/invokable.js';
import { pipe, use } from '../invokables/plan.js';
import { hoistRequired, liveCatalog, openHome, validateProgram, type Program } from './program.js';

const watered: number[] = [];

const definitions = catalog({
  'garden.readings': request({
    description: 'Greenhouse humidity readings',
    effect: 'none',
    external: false,
    labels: ['untrusted'],
    output: z.array(z.object({ humidity: z.number() })).min(1),
    binding: () => [{ humidity: 40 }, { humidity: 60 }],
  }),
  'garden.water': request({
    description: 'Water the garden',
    effect: 'mutating',
    external: false,
    input: z.object({ duration: z.number().min(1).max(60) }),
    output: z.object({ success: z.boolean() }),
    binding: (_, { duration }) => {
      watered.push(duration);
      return { success: true };
    },
  }),
});

const minutes: Program = {
  name: 'minutes',
  description: 'How long to water, from humidity readings',
  input: { type: 'array', items: { type: 'object', properties: { humidity: { type: 'number' } }, required: ['humidity'] }, minItems: 1 },
  output: {
    type: 'object',
    properties: { duration: { type: 'integer', minimum: 1, maximum: 60 } },
    required: ['duration'],
    additionalProperties: false,
  },
  source: `function run(readings) {
    const humidity = readings.reduce((sum, r) => sum + r.humidity, 0) / readings.length;
    return { duration: Math.min(60, Math.max(1, Math.round((100 - humidity) / 2))) };
  }`,
  labels: [],
};

const home = () => mkdtemp(join(tmpdir(), 'a-jit-home-'));

const setup = async (sessionLabels: Label[] = []) => {
  const dir = await home();
  const { store, errors } = await openHome(dir);
  assert.deepEqual(errors, []);
  const capabilities = liveCatalog(definitions, store.capabilities);
  const [submit] = programTools(store, definitions, () => new Set(sessionLabels));
  const call = async (args: unknown) => {
    const outcome = await executeTool(submit!, args);
    return (outcome.ok ? outcome.result : { error: outcome.error }) as any;
  };
  return { dir, store, capabilities, call };
};

const run = (invokable: { invoke: (i: Labelled, c: any) => Promise<Labelled> }, approvals: Approval[] = []) =>
  invokable.invoke(
    { value: undefined, labels: new Set() },
    { approve: async (a: Approval) => (approvals.push(a), true), signal: AbortSignal.timeout(5000) },
  );

test('validateProgram accepts a good program and lists every problem with a bad one', async () => {
  assert.deepEqual(await validateProgram(minutes), []);
  const errors = await validateProgram({
    ...minutes,
    name: '../etc',
    input: { type: 'nonsense' },
    output: { $ref: '#/$defs/x' },
    source: 'function main() {}',
  });
  assert.equal(errors.length, 4);
  assert.match(errors[0]!, /^name:/);
  assert.match(errors[1]!, /^input: .*Unsupported type/);
  assert.match(errors[2]!, /^output: .*\$ref/);
  assert.match(errors[3]!, /^source: .*function named "run"/);
});

test('validateProgram says in words where a schema is malformed', async () => {
  const errorsFor = async (input: Record<string, unknown>) => (await validateProgram({ ...minutes, input }))[0];
  // The mistake a model made in the evals: an array keyword among the properties.
  assert.equal(
    await errorsFor({ type: 'object', properties: { hours: { type: 'array', items: { type: 'number' } }, minItems: 1 } }),
    'input: properties.minItems is 1, but each entry under properties must be a schema. Put minItems on the array itself.',
  );
  assert.equal(
    await errorsFor({ type: 'array', items: { type: 'object', properties: { a: 'string' } } }),
    'input: items.properties.a is "string", but each entry under properties must be a schema.',
  );
  assert.equal(
    await errorsFor({ anyOf: [{ type: 'string' }, 3] }),
    'input: anyOf[1] is 3, but each entry of anyOf must be a schema.',
  );
  assert.equal(
    await errorsFor({ type: 'object', additionalProperties: 'no' }),
    'input: additionalProperties is "no", but it must be a schema (an object or a boolean).',
  );
  assert.equal(await errorsFor({ type: 'array', items: 5 }), 'input: items is 5, but it must be a schema (an object or a boolean).');
  assert.match(await errorsFor({ type: 'nonsense' }) ?? '', /^input: isn't a JSON Schema we can read: /);
});

test('hoistRequired moves required out of properties, at any depth, and nothing else', () => {
  const { schema, moved } = hoistRequired({
    type: 'object',
    properties: {
      hours: { type: 'array', items: { type: 'object', properties: { h: { type: 'integer' }, required: ['h'] } } },
      required: ['hours'],
    },
    required: ['other'],
  });
  assert.deepEqual(schema, {
    type: 'object',
    properties: { hours: { type: 'array', items: { type: 'object', properties: { h: { type: 'integer' } }, required: ['h'] } } },
    required: ['other', 'hours'],
  });
  assert.deepEqual(moved, ['properties.hours.items.properties.required', 'properties.required']);

  // A real property named required is a schema, so it stays.
  const real = { type: 'object', properties: { required: { type: 'boolean' } } };
  assert.deepEqual(hoistRequired(real), { schema: real, moved: [] });
});

test('submit_program accepts required inside properties, and says it moved it', async () => {
  const { store, call } = await setup();
  const input = { type: 'array', minItems: 1, items: { type: 'object', properties: { humidity: { type: 'number' }, required: ['humidity'] } } };
  const result = await call({ ...minutes, input });
  assert.equal(result.ok, true);
  assert.match(result.note, /Moved input\.items\.properties\.required/);
  assert.deepEqual(store.get('minutes')?.input, minutes.input);
});

test('submit_program saves a program that plans can use to bridge shapes', async () => {
  const { capabilities, call } = await setup();
  // Without the program, readings don't fit garden.water.
  assert.equal(compile(pipe('garden.readings', 'garden.water'), capabilities).ok, false);

  assert.deepEqual(await call(minutes), { ok: true, name: 'home.minutes' });
  const compiled = compile(pipe('garden.readings', 'home.minutes', 'garden.water'), capabilities);
  assert.ok(compiled.ok, compiled.ok ? '' : compiled.errors.join('\n'));
  assert.equal(compiled.invokable.effect, 'mutating');

  const approvals: Approval[] = [];
  const result = await run(compiled.invokable, approvals);
  assert.deepEqual(result.value, { success: true });
  assert.deepEqual(approvals.map((a) => a.input), [{ duration: 25 }]);
  assert.equal(watered.at(-1), 25);
  // The readings were untrusted, and the program's output carries that through.
  assert.deepEqual([...result.labels], ['untrusted']);
  assert.match(approvals[0]!.reasons.join(' '), /untrusted/);
});

test("a program's output carries the session labels it was written under", async () => {
  const { capabilities, call } = await setup(['private']);
  await call({ ...minutes, name: 'fixed' });
  const compiled = compile(use('home.fixed', [{ humidity: 10 }]), capabilities);
  assert.ok(compiled.ok);
  const result = await run(compiled.invokable);
  assert.deepEqual(result.value, { duration: 45 });
  assert.deepEqual([...result.labels], ['private']);
});

test("a program's output is checked against its schema on every run", async () => {
  const { capabilities, call } = await setup();
  await call({ ...minutes, name: 'wrong', source: 'function run() { return { duration: 90 }; }' });
  const compiled = compile(pipe('garden.readings', 'home.wrong', 'garden.water'), capabilities);
  assert.ok(compiled.ok);
  const before = watered.length;
  await assert.rejects(run(compiled.invokable), /plan\.pipe\[1\] \(home\.wrong\) failed: its output didn't match its output schema[\s\S]*60/);
  assert.equal(watered.length, before);
});

test('a failing program stops the plan with its error', async () => {
  const { capabilities, call } = await setup();
  await call({ ...minutes, name: 'loop', source: 'function run() { while (true) {} }' });
  const compiled = compile(pipe('garden.readings', 'home.loop'), capabilities);
  assert.ok(compiled.ok);
  await assert.rejects(run(compiled.invokable), /home\.loop\) failed: It took too long/);
});

test('submit_program returns errors and saves nothing', async () => {
  const { store, call } = await setup();
  const result = await call({ ...minutes, source: 'function run( {' });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /^source: The source doesn't load: SyntaxError/);
  assert.equal(store.list().length, 0);

  assert.equal((await call({ ...minutes, name: 'x' })).ok, true);
  assert.match((await call({ ...minutes, name: '' })).errors[0], /^name:/);
});

test("a program can't take a definition's name", async () => {
  const defs = catalog({ 'home.minutes': definitions.get('garden.readings')! });
  const { store } = await openHome(await home());
  const [submit] = programTools(store, defs, () => new Set());
  const outcome = await executeTool(submit!, minutes);
  assert.ok(outcome.ok);
  assert.match((outcome.result as any).errors[0], /already a definition/);
});

test('programs are saved in the home and load again', async () => {
  const { dir, call } = await setup(['untrusted']);
  await call(minutes);
  const saved = JSON.parse(await readFile(join(dir, 'programs', 'minutes.json'), 'utf8'));
  assert.deepEqual(saved, { ...minutes, labels: ['untrusted'] });

  await writeFile(join(dir, 'programs', 'broken.json'), '{ nope');
  await writeFile(join(dir, 'programs', 'misnamed.json'), JSON.stringify({ ...minutes, name: 'other' }));
  const { store, errors } = await openHome(dir);
  assert.deepEqual(store.list().map((p) => p.name), ['minutes']);
  assert.deepEqual(errors.map((e) => e.file), ['broken.json', 'misnamed.json']);
  assert.deepEqual(store.capabilities.get('home.minutes')?.labels, ['untrusted']);
});

test('liveCatalog sees programs as they are saved, and definitions win', async () => {
  const { store, capabilities, call } = await setup();
  assert.equal(capabilities.has('home.minutes'), false);
  await call(minutes);
  assert.equal(capabilities.has('home.minutes'), true);
  assert.deepEqual([...capabilities.keys()].sort(), ['garden.readings', 'garden.water', 'home.minutes']);
  assert.equal(capabilities.size, 3);

  const shadowed = liveCatalog(catalog({ 'home.minutes': definitions.get('garden.water')! }), store.capabilities);
  assert.equal(shadowed.get('home.minutes'), definitions.get('garden.water'));
  assert.equal(shadowed.size, 1);
});
