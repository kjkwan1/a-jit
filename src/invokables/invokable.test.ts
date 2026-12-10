import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { catalog } from '../capabilities/catalog.js';
import { request, stream, subscribe } from '../capabilities/define.js';
import type { Approval } from '../capabilities/dispatch.js';
import { compile, unlabelled, type Labelled } from './invokable.js';
import { all, collect, each, next, pipe, PlanSchema, use, type Plan } from './plan.js';

const log: string[] = [];
const File = z.object({ path: z.string() });

const capabilities = catalog({
  'files.list': request({
    description: 'List',
    effect: 'none',
    output: z.array(File),
    binding: () => [{ path: 'a' }, { path: 'b' }, { path: 'c' }],
  }),
  'files.delete': request({
    description: 'Delete',
    effect: 'destructive',
    input: File,
    output: z.string(),
    binding: (_, { path }) => {
      if (path === 'locked') throw new Error('it is locked');
      log.push(path);
      return `deleted ${path}`;
    },
  }),
  'files.read': request({
    description: 'Read',
    effect: 'none',
    external: false,
    labels: ['private'],
    input: File,
    output: z.string(),
    binding: (_, { path }) => `contents of ${path}`,
  }),
  'web.search': request({
    description: 'Search',
    effect: 'none',
    input: z.string(),
    output: z.string(),
    binding: (_, query) => `results for ${query}`,
  }),
  'text.shout': request({
    description: 'Shout',
    effect: 'none',
    external: false,
    input: z.string(),
    output: z.string(),
    binding: (_, text) => text.toUpperCase(),
  }),
  fail: request({ description: 'Fail', effect: 'none', output: z.string(), binding: () => Promise.reject(new Error('boom')) }),
  // Ignores its signal.
  hang: request({ description: 'Hang', effect: 'none', output: z.string(), binding: () => new Promise<string>(() => {}) }),
  silent: stream({
    description: 'Silent',
    output: z.number(),
    binding: async function* () {
      await new Promise(() => {});
    },
  }),
  count: stream({
    description: 'Count',
    output: z.int(),
    binding: async function* () {
      try {
        for (let i = 1; i <= 5; i++) yield i;
      } finally {
        log.push('count closed');
      }
    },
  }),
  bell: subscribe({
    description: 'Bell',
    output: z.string(),
    binding: ({ emit }) => {
      const timer = setTimeout(() => emit('ding'), 5);
      return () => {
        clearTimeout(timer);
        log.push('bell closed');
      };
    },
  }),
});

const errorsOf = (plan: Plan) => {
  const result = compile(plan, capabilities);
  return result.ok ? [] : result.errors;
};

const run = async (plan: Plan, { input = unlabelled() as Labelled, approved = true, signal = new AbortController().signal } = {}) => {
  log.length = 0;
  const result = compile(plan, capabilities);
  assert.ok(result.ok, JSON.stringify(result));
  const asked: Approval[] = [];
  let asking = 0;
  const approve = async (approval: Approval) => {
    assert.equal(asking++, 0, 'asked for two approvals at once');
    asked.push(approval);
    await new Promise((r) => setTimeout(r, 2));
    asking--;
    return approved;
  };
  const outcome = await result.invokable.invoke(input, { approve, signal }).then(
    ({ value, labels }) => ({ value, labels: [...labels], error: undefined }),
    (err: Error) => ({ value: undefined, labels: [], error: err.message }),
  );
  return { ...outcome, asked };
};

test('a string is short for use(), and the builders make plans the schema accepts', () => {
  const plan = pipe(all({ n: next('count'), list: 'files.list' }), each(use('files.read', { path: 'x' })), collect('bell', 2, { min: 0 }));
  assert.deepEqual(PlanSchema.parse(JSON.parse(JSON.stringify(plan))), plan);
  assert.deepEqual(pipe('a'), { pipe: [{ use: 'a' }] });
  for (const bad of [{}, { use: 'a', pipe: [] }, { pipe: [] }, { use: 'a', take: { collect: 2, min: 3 } }, { each: 'a' }]) {
    assert.equal(PlanSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test('pipe passes each output on, and pipes nest', async () => {
  const read = pipe('files.read', 'text.shout');
  const { value, labels } = await run(pipe(read, 'text.shout'), { input: unlabelled({ path: 'a' }) });
  assert.equal(value, 'CONTENTS OF A');
  assert.deepEqual(labels, ['private'], 'labels follow the data');
});

test('next and collect settle a stream or subscription, then close it', async () => {
  assert.equal((await run(next('count'))).value, 1);
  assert.deepEqual(log, ['count closed']);
  assert.deepEqual((await run(collect('count', 3))).value, [1, 2, 3]);
  assert.deepEqual((await run(collect('count', 10))).value, [1, 2, 3, 4, 5], 'a stream that ends early');
  assert.equal((await run(next('bell'))).value, 'ding');
  assert.deepEqual(log, ['bell closed']);
});

test('a silent stream times out, even if it ignores its signal', async () => {
  assert.match((await run(next('silent', { within: 10 }))).error!, /plan \(silent\) failed: got 0 of at least 1 value/);
  assert.deepEqual((await run(collect('silent', 5, { min: 0, within: 10 }))).value, []);
});

test('all runs steps at once, and one failure stops the rest', async () => {
  assert.deepEqual((await run(all({ n: next('count'), text: use('web.search', 'x') }))).value, { n: 1, text: 'results for x' });
  assert.match((await run(all({ a: 'hang', b: 'fail' }))).error!, /plan\.all\.b \(fail\) failed: boom/);
});

test('each over a change asks once, showing every item, before anything runs', async () => {
  const clean = pipe('files.list', each('files.delete'));
  const { value, asked } = await run(clean);
  assert.deepEqual(value, ['deleted a', 'deleted b', 'deleted c']);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.input, [{ path: 'a' }, { path: 'b' }, { path: 'c' }]);
  assert.equal(asked[0]!.reasons[0], 'It runs 3 times.');

  const declined = await run(clean, { approved: false });
  assert.match(declined.error!, /not approved/);
  assert.deepEqual(log, []);

  const nothing = await run(each('files.delete'), { input: unlabelled([]) });
  assert.deepEqual([nothing.value, nothing.asked], [[], []]);
});

test('each runs nothing if any input is invalid, and says how far it got if one fails', async () => {
  const bad = await run(each('files.delete'), { input: unlabelled([{ path: 'a' }, { path: 1 }]) });
  assert.match(bad.error!, /expected string/);
  assert.deepEqual([bad.asked, log], [[], []]);

  const locked = await run(each('files.delete'), { input: unlabelled(['a', 'locked', 'b'].map((path) => ({ path }))) });
  assert.match(locked.error!, /failed \(after 1 of 3\): it is locked/);
  assert.deepEqual(log, ['a'], 'it stops, and nothing is undone');

  assert.match((await run(each('text.shout'), { input: unlabelled('abc') })).error!, /needs a list/);
  assert.match((await run(each('text.shout'), { input: unlabelled(Array(1001).fill('x')) })).error!, /at most 1000/);
});

test('private data needs approval to leave, through any number of steps', async () => {
  const input = unlabelled({ path: 'a' });
  const leak = await run(pipe('files.read', 'text.shout', 'web.search'), { input });
  assert.deepEqual(leak.asked.map((a) => [a.name, a.input]), [['web.search', 'CONTENTS OF A']]);
  // A fixed input is part of the plan, so it can't carry the data.
  assert.equal((await run(pipe('files.read', use('web.search', 'news')), { input })).asked.length, 0);
  // Steps running at once take turns to ask.
  const both = await run(pipe('files.read', all({ a: 'web.search', b: 'web.search' })), { input });
  assert.equal(both.asked.length, 2);
});

test('aborting stops a plan, even in a binding that ignores its signal', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  assert.match((await run(pipe('hang', 'text.shout'), { signal: controller.signal })).error!, /aborted/);
});

test('compile reports every problem, with its place in the plan', () => {
  assert.deepEqual(errorsOf(pipe('nope', all({ n: 'count' }), each('constructor'))), [
    'plan.pipe[0]: unknown capability "nope".',
    'plan.pipe[1].all.n: "count" keeps giving values, so it needs take.',
    'plan.pipe[2].each: unknown capability "constructor".',
  ]);
  assert.match(errorsOf(next('files.list'))[0]!, /already gives one value/);
  assert.match(errorsOf(use('files.list', 1))[0]!, /takes no input/);
  assert.match(errorsOf(use('web.search', 1))[0]!, /invalid input for "web.search"/);
});

test('compile rejects steps that might not connect', () => {
  assert.deepEqual(errorsOf(pipe(next('count'), 'web.search')), [
    "plan.pipe[1]: the output of pipe[0] doesn't fit: expected string, got integer.",
  ]);
  assert.match(errorsOf(pipe('files.list', 'files.delete'))[0]!, /expected object, got array/);
  assert.match(errorsOf(pipe('files.list', each('web.search')))[0]!, /\[\]: expected string, got object/);
  assert.match(errorsOf(pipe('files.list', all({ a: each('files.read'), b: 'web.search' })))[0]!, /expected string, got array/);
  assert.deepEqual(errorsOf(pipe('files.list', each(pipe('files.read', 'text.shout')), each('web.search'))), []);
});

test('changes must run in order, and be known before the user approves them', () => {
  assert.match(errorsOf(all({ a: pipe('files.delete') }))[0]!, /plan\.all\.a: is destructive/);
  assert.match(errorsOf(each(pipe('files.delete', 'text.shout')))[0]!, /must be a single capability/);
  const plan = compile(pipe('files.delete', 'text.shout'), capabilities);
  assert.ok(plan.ok);
  assert.equal(plan.invokable.effect, 'destructive');
});

test('uses lists each capability in a plan once, in order', async () => {
  const { uses } = await import('./plan.js');
  const plan = pipe(all({ a: 'files.list', b: next('count') }), each(pipe('files.list', 'files.list')), 'text.shout');
  assert.deepEqual(uses(plan), ['files.list', 'count', 'text.shout']);
});

test('explainPlan picks the form by its key and says what is wrong with it, and where', async () => {
  const { explainPlan } = await import('./plan.js');
  const cases: [unknown, string[]][] = [
    [pipe('files.list', each('files.delete')), []],
    [
      { pipe: [{ use: 'count', take: { next: true }, within: 300000 }] },
      ['plan.pipe[0]: "within" goes inside take, as {"take": {"next": true, "within": 300000}}.'],
    ],
    [{ use: 'count', take: { each: true } }, [expect.take('plan.take')]],
    [{ use: 'count', take: { next: true, collect: 3 } }, [expect.take('plan.take')]],
    [{ all: { a: { use: 3 }, b: { pipe: [] } } }, ['plan.all.a.use: must be the name of a capability.', 'plan.all.b.pipe: must be a list of at least one step.']],
    [{ each: { use: 'x', pipe: ['y'] } }, ['plan.each: has "use" and "pipe", but a step is exactly one of them. Put steps together with pipe or all.']],
    [{ take: { next: true } }, ['plan: has none of "use", "pipe", "all" or "each".']],
    [{ pipe: ['files.list'] }, ['plan.pipe[0]: must be an object with one of "use", "pipe", "all" or "each".']],
    [{ each: { use: 'x', input: 1, extra: 1 } }, ['plan.each: "extra" isn\'t part of use, which takes only "use", "input", "take".']],
  ];
  for (const [raw, errors] of cases) assert.deepEqual(explainPlan(raw), errors, JSON.stringify(raw));

  const [collectError] = explainPlan({ use: 'count', take: { collect: 0, within: 5 } });
  assert.match(collectError!, /^plan\.take\.collect: /);
  assert.equal(PlanSchema.safeParse({ use: 'count', take: { collect: 0 } }).success, false);
});

const expect = {
  take: (at: string) =>
    `${at}: take must be {"next": true} or {"collect": N}, either with an optional "within" in ms, and collect with an optional "min".`,
};
