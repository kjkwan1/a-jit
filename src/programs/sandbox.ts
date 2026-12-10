import variant from '@jitl/quickjs-wasmfile-release-sync';
import {
  DefaultIntrinsics,
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';

// Runs agent-written JavaScript in QuickJS compiled to WASM. Nothing from the
// host is reachable inside: no host functions, network, files, clock or
// randomness. Every run gets a fresh runtime, so no state carries over.

export type Limits = {
  /** How long one run may take, in ms. */
  timeMs: number;
  /** How much memory one run may use, in bytes. */
  memoryBytes: number;
  /** Largest input or output, as JSON characters. */
  maxJsonLength: number;
};

export const DEFAULT_LIMITS: Limits = { timeMs: 1_000, memoryBytes: 32 * 1024 * 1024, maxJsonLength: 1_000_000 };

/** Why a program failed. `invalid` is a problem with the source, `failed` one with a run. */
export class ProgramError extends Error {
  constructor(
    message: string,
    readonly kind: 'invalid' | 'timed out' | 'out of memory' | 'failed',
  ) {
    super(message);
    this.name = 'ProgramError';
  }
}

/**
 * The WASM module, shared by runs. A run stopped for time or memory can leave
 * QuickJS unable to free its runtime, so that module is dropped and the next
 * run gets a fresh one.
 */
// The package's types describe its CommonJS build; under ESM the default export is the variant itself.
const RELEASE_SYNC = variant as unknown as QuickJSSyncVariant;

let loaded: Promise<QuickJSWASMModule> | undefined;
const quickjs = () => (loaded ??= newQuickJSWASMModuleFromVariant(RELEASE_SYNC));

/** The name the program's source must define. */
export const ENTRY = 'run';

// Without Date there is no clock; Math.random is removed below. Promises stay,
// since QuickJS needs them for async functions, but nothing ever settles one:
// programs are synchronous, and a promise as output is an error.
const INTRINSICS = { ...DefaultIntrinsics, Date: false };

const PRELUDE = `delete Math.random;`;

/**
 * Evaluates `source` and, if `input` is given, calls its `run` with it. Gives
 * the output as plain JSON data. Throws a ProgramError on anything else.
 */
async function evaluate(source: string, input: { value: unknown } | undefined, limits: Limits): Promise<unknown> {
  const current = quickjs();
  const module = await current;
  let broken = false;
  const runtime = module.newRuntime();
  const deadline = Date.now() + limits.timeMs;
  let timedOut = false;
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(() => (timedOut ||= Date.now() > deadline));
  const context = runtime.newContext({ intrinsics: INTRINSICS });

  const run = (code: string, filename: string, kind: 'invalid' | 'failed') => {
    // Always a script: code with `export` would otherwise load as a module.
    const result = context.evalCode(code, filename, { type: 'global' });
    if (result.error) {
      const error = context.dump(result.error);
      result.error.dispose();
      throw toError(error, kind, timedOut);
    }
    // Only ever a string or undefined: a source's last value could be anything, and isn't read.
    const value = context.typeof(result.value) === 'string' ? context.getString(result.value) : undefined;
    result.value.dispose();
    return value;
  };

  try {
    run(PRELUDE, 'prelude.js', 'failed');
    run(source, 'program.js', 'invalid');
    if (run(`typeof ${ENTRY}`, 'check.js', 'invalid') !== 'function') {
      throw new ProgramError(`The source must define a function named "${ENTRY}" that takes the input and returns the output.`, 'invalid');
    }
    if (!input) return undefined;

    const json = JSON.stringify(input.value);
    if (json !== undefined && json.length > limits.maxJsonLength) {
      throw new ProgramError(`The input is larger than ${limits.maxJsonLength} characters of JSON.`, 'failed');
    }
    setGlobal(context, '__input', json ?? 'null');
    const output = run(
      `(() => {
        const input = JSON.parse(globalThis.__input);
        delete globalThis.__input;
        const output = ${ENTRY}(input);
        if (output !== null && typeof output === 'object' && typeof output.then === 'function') {
          throw new TypeError('${ENTRY} must return its output, not a promise.');
        }
        return JSON.stringify(output);
      })()`,
      'call.js',
      'failed',
    );
    if (output === undefined) return undefined;
    if (typeof output !== 'string' || output.length > limits.maxJsonLength) {
      throw new ProgramError(`The output is larger than ${limits.maxJsonLength} characters of JSON.`, 'failed');
    }
    return JSON.parse(output);
  } catch (err) {
    if (err instanceof ProgramError && (err.kind === 'timed out' || err.kind === 'out of memory')) broken = true;
    throw err;
  } finally {
    if (broken) {
      if (loaded === current) loaded = undefined;
    } else {
      try {
        context.dispose();
        runtime.dispose();
      } catch {
        if (loaded === current) loaded = undefined;
      }
    }
  }
}

function setGlobal(context: QuickJSContext, name: string, value: string) {
  const handle = context.newString(value);
  context.setProp(context.global, name, handle);
  handle.dispose();
}

function toError(error: unknown, kind: 'invalid' | 'failed', timedOut: boolean): ProgramError {
  const { name, message } =
    typeof error === 'object' && error !== null ? (error as { name?: unknown; message?: unknown }) : { name: undefined, message: error };
  if (timedOut) return new ProgramError('It took too long and was stopped.', 'timed out');
  if (name === 'InternalError' && /out of memory|stack overflow/i.test(String(message))) {
    return new ProgramError(`It ran out of memory (${String(message)}).`, 'out of memory');
  }
  const text = name ? `${String(name)}: ${String(message)}` : String(message);
  return new ProgramError(kind === 'invalid' ? `The source doesn't load: ${text}` : `It threw ${text}`, kind);
}

/** Checks that `source` loads and defines `run`, without calling it. */
export const check = (source: string, limits: Limits = DEFAULT_LIMITS): Promise<void> =>
  evaluate(source, undefined, limits).then(() => undefined);

/** Runs `source` once on `input`. */
export const execute = (source: string, input: unknown, limits: Limits = DEFAULT_LIMITS): Promise<unknown> =>
  evaluate(source, { value: input }, limits);
