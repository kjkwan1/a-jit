import { z } from 'zod';

/**
 * A plan describes an invokable as plain data: which capabilities to run and
 * how their values connect. It can't run anything itself. `compile` checks it
 * against a catalog, and the host makes every call through `authorize`.
 */
export type Plan = Use | { pipe: Plan[] } | { all: Record<string, Plan> } | { each: Plan };

/** Runs one capability. */
export type Use = {
  use: string;
  /** Replaces whatever value reaches this step. */
  input?: unknown;
  /** Turns a stream or subscription into one value. Required for those, and only for those. */
  take?: Take;
};

/**
 * `next` gives the first value to arrive. `collect` gives a list of up to that
 * many, whatever has arrived after `within` ms, and fails below `min` (1 unless
 * set). Both start listening when they run, so they never see earlier values.
 */
export type Take = { next: true; within?: number } | { collect: number; min?: number; within?: number };

export const DEFAULT_WITHIN_MS = 10_000;

/** Caps both `collect` and the list `each` accepts. */
export const MAX_ITEMS = 1000;

const Within = z.int().positive().max(3_600_000).exactOptional();

const TakeSchema = z.union([
  z.strictObject({ next: z.literal(true), within: Within }),
  z
    .strictObject({
      collect: z.int().positive().max(MAX_ITEMS),
      min: z.int().nonnegative().exactOptional(),
      within: Within,
    })
    .refine((take) => (take.min ?? 1) <= take.collect, 'min must not be more than collect'),
]);

/** Parses a plan from outside, e.g. one a model wrote. */
export const PlanSchema: z.ZodType<Plan> = z.lazy(() =>
  z.union([
    z.strictObject({ use: z.string(), input: z.unknown().exactOptional(), take: TakeSchema.exactOptional() }),
    z.strictObject({ pipe: z.array(PlanSchema).min(1) }),
    z.strictObject({ all: z.record(z.string(), PlanSchema) }),
    z.strictObject({ each: PlanSchema }),
  ]),
);

/** Every capability a plan uses, once each, in the order they appear. */
export function uses(plan: Plan): string[] {
  const names = new Set<string>();
  const visit = (p: Plan): void => {
    if ('use' in p) names.add(p.use);
    else if ('pipe' in p) p.pipe.forEach(visit);
    else if ('all' in p) Object.values(p.all).forEach(visit);
    else visit(p.each);
  };
  visit(plan);
  return [...names];
}

// ─── Builders ────────────────────────────────────────────────────────────────
// The same plans, written in code. A string is short for `use(name)`.

type Step = Plan | string;

const toPlan = (step: Step): Plan => (typeof step === 'string' ? { use: step } : step);

/** Runs a capability, optionally with a fixed input. */
export const use = (name: string, input?: unknown): Use => (input === undefined ? { use: name } : { use: name, input });

/** The next value of a stream or subscription. */
export const next = (step: Use | string, options: { within?: number } = {}): Use => ({
  ...(toPlan(step) as Use),
  take: { next: true, ...options },
});

/** Up to `count` values of a stream or subscription, as a list. */
export const collect = (step: Use | string, count: number, options: { min?: number; within?: number } = {}): Use => ({
  ...(toPlan(step) as Use),
  take: { collect: count, ...options },
});

/** One after another: each step's output is the next one's input. */
export const pipe = (...steps: Step[]): Plan => ({ pipe: steps.map(toPlan) });

/** Several at once, each given the same input. Gives an object with every output. Reads only. */
export const all = (steps: Record<string, Step>): Plan => ({
  all: Object.fromEntries(Object.entries(steps).map(([key, step]) => [key, toPlan(step)])),
});

/** Once for every item of a list, in order. Gives a list of outputs. */
export const each = (step: Step): Plan => ({ each: toPlan(step) });
