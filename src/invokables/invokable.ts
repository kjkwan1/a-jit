import { z } from 'zod';
import type { Catalog } from '../capabilities/catalog.js';
import type { Capability, EffectType, Label } from '../capabilities/define.js';
import { authorize, type Approve, type Run } from '../capabilities/dispatch.js';
import { toView } from '../capabilities/view.js';
import { isRecursive, misfit, type JsonSchema } from './fits.js';
import { DEFAULT_WITHIN_MS, MAX_ITEMS, type Plan, type Take, type Use } from './plan.js';

/** A value on its way through a plan, with the labels of the data it may be based on. */
export type Labelled = { value: unknown; labels: ReadonlySet<Label> };

export type Context = { approve: Approve; signal: AbortSignal };

/** A value's type. `optional` means it may also be undefined. */
type Shape = { schema: JsonSchema; optional: boolean };

/**
 * Takes an input and eventually gives an output. Capabilities, pipes, `all` and
 * `each` all become one, so they nest freely.
 */
export type Invokable = {
  /** What the input must fit: one shape for every step it reaches. Empty if none uses it. */
  readonly accepts: readonly Shape[];
  /** The output's shape, or undefined if it gives nothing. */
  readonly gives: Shape | undefined;
  /** The most severe effect of anything inside. */
  readonly effect: EffectType;
  invoke(input: Labelled, context: Context): Promise<Labelled>;
};

/** A single capability can also run for a whole list on one approval. */
type Step = Invokable & { invokeEach?: (inputs: Labelled, context: Context) => Promise<Labelled> };

/** Why a step stopped a plan: its input didn't fit, the user didn't approve it, it timed out, or it threw. */
export type FailureKind = 'invalid' | 'declined' | 'timed out' | 'failed';

/**
 * A step that stopped a plan. `at` is its path in the plan, e.g.
 * `plan.pipe[1]`, and `capability` what it ran. A `declined` message is the
 * host's own; any other may come from the capability.
 */
export class StepError extends Error {
  readonly at: string;
  readonly capability: string | undefined;
  readonly kind: FailureKind;
  constructor(message: string, details: { at: string; capability?: string; kind: FailureKind; cause?: unknown }) {
    super(message, { cause: details.cause });
    this.name = 'StepError';
    this.at = details.at;
    this.capability = details.capability;
    this.kind = details.kind;
  }
}

/** A stream gave too few values within its time limit. */
class TimedOut extends Error {}

export type CompileResult = { ok: true; invokable: Invokable } | { ok: false; errors: string[] };

const SEVERITY: readonly EffectType[] = ['none', 'mutating', 'destructive'];
const worst = (effects: EffectType[]) => SEVERITY[Math.max(0, ...effects.map((e) => SEVERITY.indexOf(e)))]!;

const NO_LABELS: ReadonlySet<Label> = new Set();
const union = (...sets: Iterable<Label>[]): ReadonlySet<Label> => new Set(sets.flatMap((set) => [...set]));

/** The input to start a plan with, when it isn't based on any labelled data. */
export const unlabelled = (value?: unknown): Labelled => ({ value, labels: NO_LABELS });

/** Stands in for a type that can't be described inside another, so it only fits steps that accept anything. */
const UNKNOWN: JsonSchema = {};
const nested = (shape: Shape | undefined): JsonSchema => (!shape || isRecursive(shape.schema) ? UNKNOWN : shape.schema);

/**
 * Turns a plan into an invokable, or lists everything wrong with it: unknown
 * capabilities, invalid fixed inputs, and outputs that might not fit the step
 * they go to.
 */
export function compile(plan: Plan, capabilities: Catalog): CompileResult {
  const errors: string[] = [];
  const step = compileStep(plan, capabilities, 'plan', errors);
  return step && !errors.length ? { ok: true, invokable: step } : { ok: false, errors };
}

/** Compiles one part of a plan. Returns undefined, having added to `errors`, if it's unusable. */
function compileStep(plan: Plan, capabilities: Catalog, at: string, errors: string[]): Step | undefined {
  if ('use' in plan) return compileUse(plan, capabilities, at, errors);
  if ('pipe' in plan) {
    return compilePipe(plan.pipe.map((p, i) => compileStep(p, capabilities, `${at}.pipe[${i}]`, errors)), at, errors);
  }
  if ('all' in plan) {
    const entries = Object.entries(plan.all).map(
      ([key, p]) => [key, compileStep(p, capabilities, `${at}.all.${key}`, errors)] as const,
    );
    return compileAll(entries, at, errors);
  }
  return compileEach(compileStep(plan.each, capabilities, `${at}.each`, errors), at, errors);
}

// ─── use ─────────────────────────────────────────────────────────────────────

const acceptsUndefined = (schema: z.ZodType) => schema.safeParse(undefined).success;

function compileUse(plan: Use, capabilities: Catalog, at: string, errors: string[]): Step | undefined {
  const { use: name, take } = plan;
  const fail = (message: string) => void errors.push(`${at}: ${message}`);
  const capability = capabilities.get(name);
  if (!capability) return fail(`unknown capability "${name}".`);
  if (capability.kind === 'request' && take) return fail(`"${name}" already gives one value, so it can't use take.`);
  if (capability.kind !== 'request' && !take) return fail(`"${name}" keeps giving values, so it needs take.`);

  const fixed = plan.input !== undefined;
  if (fixed) {
    if (!capability.input) return fail(`"${name}" takes no input.`);
    const parsed = capability.input.safeParse(plan.input);
    if (!parsed.success) return fail(`invalid input for "${name}":\n${z.prettifyError(parsed.error)}`);
  }

  const { inputSchema, outputSchema } = toView(name, capability);
  const usesInput = capability.input !== undefined && !fixed;

  const run = async (inputs: unknown[], inputLabels: ReadonlySet<Label>, { approve, signal }: Context) => {
    // A fixed input is part of the plan, so it isn't based on the data passing through.
    const carried = usesInput ? inputLabels : NO_LABELS;
    const values: unknown[] = [];
    let authorized = false;
    try {
      const { labels, runs } = await authorize(
        { capabilities, name, inputLabels: carried, approve, signal },
        fixed ? inputs.map(() => plan.input) : inputs,
      );
      authorized = true;
      for (const run of runs) values.push(await settle(run, take, signal));
      return { values, labels: union(labels, carried) };
    } catch (err) {
      signal.throwIfAborted();
      const message = err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);
      const progress = inputs.length > 1 && values.length ? ` (after ${values.length} of ${inputs.length})` : '';
      // Before it runs, only the input or the approval can stop it: the capability was checked when compiling.
      const kind: FailureKind = !authorized
        ? err instanceof z.ZodError
          ? 'invalid'
          : 'declined'
        : err instanceof TimedOut
          ? 'timed out'
          : 'failed';
      throw new StepError(`${at} (${name}) failed${progress}: ${message}`, { at, capability: name, kind, cause: err });
    }
  };

  return {
    accepts: usesInput ? [{ schema: inputSchema!, optional: acceptsUndefined(capability.input!) }] : [],
    gives: usedOutput(capability, outputSchema, take),
    effect: capability.effect,
    invoke: async ({ value, labels: inputLabels }, context) => {
      const { values, labels } = await run([value], inputLabels, context);
      return { value: values[0], labels };
    },
    invokeEach: async ({ value, labels: inputLabels }, context) => {
      const { values, labels } = await run(value as unknown[], inputLabels, context);
      return { value: values, labels };
    },
  };
}

function usedOutput(capability: Capability, schema: JsonSchema | undefined, take: Take | undefined): Shape | undefined {
  if (!capability.output || !schema) return undefined;
  const shape = { schema, optional: acceptsUndefined(capability.output) };
  if (!take || 'next' in take) return shape;
  const items = shape.optional ? UNKNOWN : nested(shape);
  return { schema: { type: 'array', items, minItems: take.min ?? 1, maxItems: take.collect }, optional: false };
}

/**
 * Waits for the one value a run settles on. Stops waiting on a timeout or abort
 * even if the binding ignores its signal.
 */
async function settle(run: Run, take: Take | undefined, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const count = take && 'collect' in take ? take.collect : 1;
  const min = take && 'collect' in take ? (take.min ?? 1) : 1;
  const within = take?.within ?? DEFAULT_WITHIN_MS;

  const items: unknown[] = [];
  const stop = new AbortController();
  const interrupted = Promise.withResolvers<void>();
  const onAbort = () => interrupted.resolve();
  signal.addEventListener('abort', onAbort, { once: true });
  // A request takes as long as it takes: only streams can stay silent forever.
  let timedOut = false;
  const timer =
    take &&
    setTimeout(() => {
      timedOut = true;
      interrupted.resolve();
    }, within);

  const reading = (async () => {
    for await (const item of run(AbortSignal.any([signal, stop.signal]))) {
      if (stop.signal.aborted) return;
      items.push(item);
      if (items.length === count) return;
    }
  })();

  try {
    await Promise.race([reading, interrupted.promise]);
  } catch (err) {
    // With every value in hand, a failed cleanup doesn't matter.
    if (items.length < count) throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    stop.abort();
    reading.catch(() => {});
  }

  signal.throwIfAborted();
  if (items.length < min) {
    const what = `got ${items.length} of at least ${min} ${min === 1 ? 'value' : 'values'}`;
    throw timedOut ? new TimedOut(`${what} within ${within} ms.`) : new Error(`${what} before it ended.`);
  }
  return take && 'collect' in take ? items : items[0];
}

// ─── pipe, all, each ─────────────────────────────────────────────────────────

/** Why a step's output might not fit the next step's input, if so. */
function connectionProblem(gives: Shape | undefined, accepts: readonly Shape[]): string | undefined {
  for (const wanted of accepts) {
    if (!gives) {
      if (wanted.optional) continue;
      return 'it needs an input, but the step before gives nothing';
    }
    if (gives.optional && !wanted.optional) return 'the step before may give nothing';
    const problem = misfit(gives.schema, wanted.schema);
    if (problem) return problem;
  }
  return undefined;
}

function compilePipe(steps: (Step | undefined)[], at: string, errors: string[]): Step | undefined {
  // A step that takes no input lets nothing through, so each only depends on the one before.
  for (const [i, step] of steps.entries()) {
    const before = steps[i - 1];
    const problem = step && before && connectionProblem(before.gives, step.accepts);
    if (problem) errors.push(`${at}.pipe[${i}]: the output of pipe[${i - 1}] doesn't fit: ${problem}.`);
  }
  if (!isComplete(steps)) return undefined;

  return {
    accepts: steps[0]!.accepts,
    gives: steps.at(-1)!.gives,
    effect: worst(steps.map((s) => s.effect)),
    invoke: async (input, context) => {
      let current = input;
      for (const step of steps) current = await step.invoke(current, context);
      return current;
    },
  };
}

function compileAll(entries: (readonly [string, Step | undefined])[], at: string, errors: string[]): Step | undefined {
  for (const [key, step] of entries) {
    if (step && step.effect !== 'none') {
      errors.push(`${at}.all.${key}: is ${step.effect}. Steps in all run at once, so they can only read. Use pipe for changes.`);
    }
  }
  const steps = entries.map(([, step]) => step);
  if (!isComplete(steps)) return undefined;
  const keys = entries.map(([key]) => key);

  const given = entries.filter(([, step]) => step!.gives);
  return {
    accepts: steps.flatMap((s) => s.accepts),
    gives: {
      schema: {
        type: 'object',
        properties: Object.fromEntries(given.map(([key, step]) => [key, nested(step!.gives)])),
        required: given.filter(([, step]) => !step!.gives!.optional).map(([key]) => key),
        additionalProperties: false,
      },
      optional: false,
    },
    effect: 'none',
    invoke: async (input, context) => {
      // One failure stops the rest.
      const stop = new AbortController();
      const own = { approve: oneAtATime(context.approve), signal: AbortSignal.any([context.signal, stop.signal]) };
      try {
        const results = await Promise.all(steps.map((step) => step.invoke(input, own)));
        return {
          value: Object.fromEntries(results.map(({ value }, i) => [keys[i]!, value])),
          labels: union(...results.map((r) => r.labels)),
        };
      } finally {
        stop.abort();
      }
    },
  };
}

/** The page shows one approval at a time, so steps running at once must queue. */
function oneAtATime(approve: Approve): Approve {
  let last: Promise<unknown> = Promise.resolve();
  return (approval, signal) => {
    const answer = last.then(() => !signal.aborted && approve(approval, signal));
    last = answer.catch(() => {});
    return answer;
  };
}

function compileEach(step: Step | undefined, at: string, errors: string[]): Step | undefined {
  if (!step) return undefined;
  if (step.effect !== 'none' && !step.invokeEach) {
    // Its inputs would only be known one by one, so the user couldn't approve them together.
    errors.push(`${at}.each: is ${step.effect}, so it must be a single capability. Do the other steps in their own each first.`);
    return undefined;
  }

  const { invokeEach } = step;
  return {
    accepts: [
      // MAX_ITEMS is checked when it runs: few outputs declare a maximum length.
      { schema: { type: 'array' }, optional: false },
      ...step.accepts.map(({ schema }) => ({ schema: { type: 'array', items: schema }, optional: false })),
    ],
    gives: {
      schema: { type: 'array', items: step.gives?.optional ? UNKNOWN : nested(step.gives), maxItems: MAX_ITEMS },
      optional: false,
    },
    effect: step.effect,
    invoke: async (input, context) => {
      const { value: items, labels } = input;
      if (!Array.isArray(items) || items.length > MAX_ITEMS) {
        throw new StepError(`${at}.each needs a list of at most ${MAX_ITEMS} items.`, { at: `${at}.each`, kind: 'invalid' });
      }
      if (invokeEach) return invokeEach(input, context);
      const results: Labelled[] = [];
      for (const value of items) results.push(await step.invoke({ value, labels }, context));
      return { value: results.map((r) => r.value), labels: union(labels, ...results.map((r) => r.labels)) };
    },
  };
}

const isComplete = (steps: (Step | undefined)[]): steps is Step[] => steps.every((step) => step !== undefined);
