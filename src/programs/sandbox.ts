import variant from '@jitl/quickjs-wasmfile-release-sync';
import { build, transform } from 'esbuild';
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
//
// A program is a small module: it exports `input` and `output` as Zod schemas
// and a function `run`. Its schemas are evaluated in here too, with Zod loaded,
// so the model's code never runs on the host.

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
 * Zod, bundled as one script for QuickJS. Loaded only when a program is
 * submitted, to turn its schemas into JSON Schema; built once per process.
 */
let zodBundle: Promise<string> | undefined;
const zodScript = () =>
  (zodBundle ??= build({
    stdin: { contents: `import * as z from "zod"; globalThis.__zod = z;`, resolveDir: import.meta.dirname, loader: 'js' },
    bundle: true,
    write: false,
    format: 'iife',
    minify: true,
    logLevel: 'silent',
  }).then((result) => result.outputFiles[0]!.text));

/**
 * Stands in for Zod when a program runs. Schemas were turned into JSON Schema
 * when the program was submitted, so building them again would only cost
 * time: every property and call gives the stand-in back.
 */
const ZOD_STAND_IN = `(() => {
  const stand = new Proxy(function () {}, {
    get: (_, key) => (key === Symbol.toPrimitive || key === 'then' || key === 'toJSON' ? undefined : stand),
    apply: () => stand,
    construct: () => stand,
  });
  return stand;
})()`;

/**
 * The program's source as a script for QuickJS: ES module syntax and
 * TypeScript compiled away, made to give its exports. Compiled on the host by
 * esbuild, which only parses it. Kept by source, since a program runs often.
 */
const compiled = new Map<string, Promise<string>>();
const MAX_COMPILED = 256;

async function toScript(source: string): Promise<string> {
  let script = compiled.get(source);
  if (!script) {
    script = transform(source, { loader: 'ts', format: 'cjs', target: 'es2022', logLevel: 'silent' }).then(
      ({ code }) => code,
      (err: { errors?: { text: string; location?: { line: number; column: number } | null }[] }) => {
        const first = err.errors?.[0];
        const where = first?.location ? ` (line ${first.location.line}, column ${first.location.column + 1})` : '';
        throw new ProgramError(`The source doesn't load: SyntaxError: ${first?.text ?? String(err)}${where}`, 'invalid');
      },
    );
    if (compiled.size >= MAX_COMPILED) compiled.delete(compiled.keys().next().value!);
    compiled.set(source, script);
  }
  return script;
}

/** Runs the compiled module and leaves its exports in `globalThis.__exports`. */
const moduleWrapper = (code: string, zod: string) => `globalThis.__exports = ((z) => {
  const module = { exports: {} };
  let exports = module.exports;
  const require = (name) => {
    if (name === 'zod' || name === 'zod/v4') return z;
    throw new Error('Programs can only import "zod", not "' + name + '".');
  };
  ${code}
  ;const mod = module.exports;
  // Leniency for declarations that forgot their export.
  if (typeof ${ENTRY} === 'function' && !('${ENTRY}' in mod)) mod.${ENTRY} = ${ENTRY};
  if (typeof input !== 'undefined' && !('input' in mod)) mod.input = input;
  if (typeof output !== 'undefined' && !('output' in mod)) mod.output = output;
  return mod;
})(${zod});`;

type Mode = { kind: 'describe' } | { kind: 'run'; value: unknown };

/**
 * Evaluates `source` as a module. To describe it, loads Zod and gives the JSON
 * Schemas of its `input` and `output` exports. To run it, calls its `run` with
 * the input and gives the output as plain JSON data. Throws a ProgramError on
 * anything else.
 */
async function evaluate(source: string, mode: Mode, limits: Limits): Promise<unknown> {
  const code = await toScript(source);
  const zod = mode.kind === 'describe' ? await zodScript() : undefined;
  const current = quickjs();
  const module = await current;
  let broken = false;
  const runtime = module.newRuntime();
  let deadline = Date.now() + limits.timeMs;
  let timedOut = false;
  // Zod needs room of its own, beyond what the program may use.
  runtime.setMemoryLimit(limits.memoryBytes + (zod ? 32 * 1024 * 1024 : 0));
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(() => (timedOut ||= Date.now() > deadline));
  const context = runtime.newContext({ intrinsics: INTRINSICS });

  const run = (script: string, filename: string, kind: 'invalid' | 'failed') => {
    const result = context.evalCode(script, filename, { type: 'global' });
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
    if (zod) {
      run(zod, 'zod.js', 'failed');
      // Loading Zod doesn't count against the program's time.
      deadline = Date.now() + limits.timeMs;
    }
    run(moduleWrapper(code, zod ? 'globalThis.__zod' : ZOD_STAND_IN), 'program.js', 'invalid');
    if (run(`typeof __exports.${ENTRY}`, 'check.js', 'invalid') !== 'function') {
      throw new ProgramError(`The source must export a function named "${ENTRY}" that takes the input and returns the output.`, 'invalid');
    }

    if (mode.kind === 'describe') {
      const described = run(
        `(() => {
          const z = globalThis.__zod;
          const schemas = {};
          const problems = [];
          for (const [side, io] of [['input', 'input'], ['output', 'output']]) {
            const schema = __exports[side];
            if (!(schema instanceof z.ZodType)) {
              problems.push(side + ': export it as a Zod schema, e.g. export const ' + side + ' = z.object({ ... }).');
              continue;
            }
            try {
              schemas[side] = z.toJSONSchema(schema, { io, reused: 'inline', unrepresentable: 'throw' });
            } catch (err) {
              problems.push(side + ': it has no JSON form (' + (err && err.message || err) + '). Use plain data types: no dates, maps, sets or functions.');
            }
          }
          return JSON.stringify({ schemas, problems });
        })()`,
        'describe.js',
        'invalid',
      );
      const { schemas, problems } = JSON.parse(described!) as { schemas: unknown; problems: string[] };
      if (problems.length) throw new ProgramError(problems.join('\n'), 'invalid');
      return schemas;
    }

    const json = JSON.stringify(mode.value);
    if (json !== undefined && json.length > limits.maxJsonLength) {
      throw new ProgramError(`The input is larger than ${limits.maxJsonLength} characters of JSON.`, 'failed');
    }
    setGlobal(context, '__input', json ?? 'null');
    const output = run(
      `(() => {
        const input = JSON.parse(globalThis.__input);
        delete globalThis.__input;
        const output = __exports.${ENTRY}(input);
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

/** JSON Schemas of a program's `input` and `output`, as Zod gives them. */
export type ProgramSchemas = { input: Record<string, unknown>; output: Record<string, unknown> };

/**
 * Checks that `source` loads and exports `run`, `input` and `output`, without
 * calling `run`, and gives the JSON Schemas of its input and output. Done once,
 * when a program is submitted.
 */
export const describe = (source: string, limits: Limits = DEFAULT_LIMITS): Promise<ProgramSchemas> =>
  evaluate(source, { kind: 'describe' }, limits) as Promise<ProgramSchemas>;

/** Runs `source` once on `input`. */
export const execute = (source: string, input: unknown, limits: Limits = DEFAULT_LIMITS): Promise<unknown> =>
  evaluate(source, { kind: 'run', value: input }, limits);
