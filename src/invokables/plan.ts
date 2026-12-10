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

const NextSchema = z.strictObject({ next: z.literal(true), within: Within });
const CollectSchema = z
    .strictObject({
      collect: z.int().positive().max(MAX_ITEMS),
      min: z.int().nonnegative().exactOptional(),
      within: Within,
    })
    .refine((take) => (take.min ?? 1) <= take.collect, 'min must not be more than collect');
const TakeSchema = z.union([NextSchema, CollectSchema]);

/** Parses a plan from outside, e.g. one a model wrote. */
export const PlanSchema: z.ZodType<Plan> = z.lazy(() =>
  z.union([
    z.strictObject({ use: z.string(), input: z.unknown().exactOptional(), take: TakeSchema.exactOptional() }),
    z.strictObject({ pipe: z.array(PlanSchema).min(1) }),
    z.strictObject({ all: z.record(z.string(), PlanSchema) }),
    z.strictObject({ each: PlanSchema }),
  ]),
);

// ─── Explaining a plan that isn't one ──────────────────────────────────────────
// PlanSchema is a union, so Zod can't tell which form a broken plan meant and only
// says "Invalid input". These checks pick the form by its key, then say what is
// wrong with that form and where.

const FORMS = ['use', 'pipe', 'all', 'each'] as const;
const USE_FIELDS = ['use', 'input', 'take'];
const TAKE_HINT = 'take must be {"next": true} or {"collect": N}, either with an optional "within" in ms, and collect with an optional "min"';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const pathOf = (at: string, path: readonly PropertyKey[]) =>
  path.reduce<string>((p, key) => (typeof key === 'number' ? `${p}[${key}]` : `${p}.${String(key)}`), at);

const issuesOf = (schema: z.ZodType, value: unknown, at: string): string[] =>
  schema.safeParse(value).error?.issues.map((issue) => `${pathOf(at, issue.path)}: ${issue.message}`) ?? [];

/**
 * Everything wrong with something that was meant to be a plan, with the path
 * of each problem, e.g. `plan.pipe[0].take: ...`. Empty if it is a plan.
 */
export function explainPlan(raw: unknown, at = 'plan'): string[] {
  if (!isObject(raw)) return [`${at}: must be an object with one of "use", "pipe", "all" or "each".`];
  const forms = FORMS.filter((form) => form in raw);
  if (forms.length !== 1) {
    return [
      forms.length
        ? `${at}: has ${forms.map((f) => `"${f}"`).join(' and ')}, but a step is exactly one of them. Put steps together with pipe or all.`
        : `${at}: has none of "use", "pipe", "all" or "each".`,
    ];
  }
  const form = forms[0]!;
  const extra = Object.keys(raw).filter((key) => (form === 'use' ? !USE_FIELDS.includes(key) : key !== form));
  const errors = extra.map((key) =>
    form === 'use' && key === 'within'
      ? `${at}: "within" goes inside take, as {"take": {"next": true, "within": 300000}}.`
      : `${at}: "${key}" isn't part of ${form}${form === 'use' ? `, which takes only ${USE_FIELDS.map((f) => `"${f}"`).join(', ')}` : ''}.`,
  );

  switch (form) {
    case 'use': {
      if (typeof raw.use !== 'string') errors.push(`${at}.use: must be the name of a capability.`);
      if (raw.take !== undefined) errors.push(...explainTake(raw.take, `${at}.take`));
      return errors;
    }
    case 'pipe': {
      if (!Array.isArray(raw.pipe) || !raw.pipe.length) return [...errors, `${at}.pipe: must be a list of at least one step.`];
      return [...errors, ...raw.pipe.flatMap((step, i) => explainPlan(step, `${at}.pipe[${i}]`))];
    }
    case 'all': {
      if (!isObject(raw.all)) return [...errors, `${at}.all: must be an object of steps by key.`];
      return [...errors, ...Object.entries(raw.all).flatMap(([key, step]) => explainPlan(step, `${at}.all.${key}`))];
    }
    case 'each':
      return [...errors, ...explainPlan(raw.each, `${at}.each`)];
  }
}

function explainTake(take: unknown, at: string): string[] {
  if (isObject(take) && 'next' in take && !('collect' in take)) return issuesOf(NextSchema, take, at);
  if (isObject(take) && 'collect' in take && !('next' in take)) return issuesOf(CollectSchema, take, at);
  return [`${at}: ${TAKE_HINT}.`];
}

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
