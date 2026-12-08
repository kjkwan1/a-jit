import type { Catalog } from './catalog.js';
import type { Capability, Label, Teardown } from './define.js';

// The only way to run a capability: validates its input and output, asks for
// approval when the call needs it, and owns its lifecycle.

/**
 * A call that needs the user's approval. `input` is exactly what the binding
 * will receive, or a list of inputs if it will run more than once.
 */
export type Approval = {
  name: string;
  capability: Capability;
  input: unknown;
  /** Why it needs approval, in words for the user. */
  reasons: string[];
};

/** Asks the user. Must resolve to false once `signal` aborts. */
export type Approve = (approval: Approval, signal: AbortSignal) => Promise<boolean>;

type Access = {
  /** What the caller may use. Anything else doesn't exist for it. */
  capabilities: Catalog;
  name: string;
  /** Labels of the data that the input may be based on. */
  inputLabels: ReadonlySet<Label>;
  approve: Approve;
  signal: AbortSignal;
};

export type Call = Access & {
  input: unknown;
  /** Called with the capability's labels before its first value. */
  onLabels: (labels: readonly Label[]) => void;
};

/** One approved run of a capability, with its input already fixed. */
export type Run = (signal: AbortSignal) => AsyncGenerator<unknown>;

function approvalReasons(capability: Capability, inputLabels: ReadonlySet<Label>): string[] {
  const reasons: string[] = [];
  if (capability.effect !== 'none') {
    reasons.push(capability.effect === 'destructive' ? 'It may lose data.' : 'It changes something.');
    if (inputLabels.has('untrusted')) {
      reasons.push('Its input may be based on untrusted data.');
    }
  }
  if (capability.input && capability.external !== false && inputLabels.has('private')) {
    reasons.push('It may send private data outside your network.');
  }
  return reasons;
}

/**
 * Clears a capability to run once for each of `rawInputs`, asking the user at
 * most once for all of them. Throws if the caller doesn't have it, any input is
 * invalid or the user says no, so either every run is cleared or none is.
 */
export async function authorize(
  { capabilities, name, inputLabels, approve, signal }: Access,
  rawInputs: readonly unknown[],
): Promise<{ labels: readonly Label[]; runs: Run[] }> {
  const capability = capabilities.get(name);
  if (!capability) {
    throw new Error(`Unknown capability "${name}".`);
  }
  // Parsed once, so what the user approves is what runs.
  const inputs = rawInputs.map((raw) => capability.input?.parse(raw));

  const reasons = approvalReasons(capability, inputLabels);
  if (reasons.length && inputs.length) {
    const once = inputs.length === 1;
    const approval = {
      name,
      capability,
      input: once ? inputs[0] : inputs,
      reasons: once ? reasons : [`It runs ${inputs.length} times.`, ...reasons],
    };
    if (!(await approve(approval, signal))) {
      throw new Error(`"${name}" was not approved.`);
    }
  }
  return {
    labels: capability.labels ?? [],
    runs: inputs.map((input) => (signal) => run(capability, capability.input ? [input] : [], signal)),
  };
}

/** Runs a capability once, as an AsyncIterable of validated outputs, whatever its kind. */
export async function* dispatch({ input, onLabels, ...access }: Call): AsyncGenerator<unknown> {
  const { labels, runs } = await authorize(access, [input]);
  if (access.signal.aborted) {
    return;
  }
  onLabels(labels);
  yield* runs[0]!(access.signal);
}

function parseOutput(capability: Capability, raw: unknown) {
  return capability.output ? capability.output.parse(raw) : undefined;
}

/**
 * Every kind as one shape. A request yields its result once and ends; streams
 * and subscriptions run until they end or `signal` aborts.
 */
async function* run(capability: Capability, args: unknown[], signal: AbortSignal): AsyncGenerator<unknown> {
  switch (capability.kind) {
    case 'request': {
      yield parseOutput(capability, await capability.binding({ signal }, ...args));
      return;
    }
    case 'stream': {
      for await (const item of capability.binding({ signal }, ...args)) {
        if (signal.aborted) {
          return;
        }
        yield parseOutput(capability, item);
      }
      return;
    }
    case 'subscribe': {
      yield* subscribe(capability, args, signal);
      return;
    }
  }
}

/** Turns a push-style binding into a pull: emitted events queue until they are read. */
async function* subscribe(capability: Capability & { kind: 'subscribe' }, args: unknown[], signal: AbortSignal) {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let failure: unknown;

  const emit = (event: unknown) => {
    try {
      queue.push(parseOutput(capability, event));
    } catch (err) {
      failure = err;
    }
    wake?.();
  };

  const onAbort = () => wake?.();
  signal.addEventListener('abort', onAbort);

  let teardown: Teardown = () => {};
  try {
    teardown = await capability.binding({ signal, emit }, ...args);
    while (!signal.aborted) {
      if (failure) {
        throw failure;
      }
      if (queue.length) {
        yield queue.shift();
        continue;
      }
      await new Promise<void>((resolve) => (wake = resolve));
      wake = undefined;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    await teardown();
  }
}
