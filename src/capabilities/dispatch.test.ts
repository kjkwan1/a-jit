import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { catalog } from "./catalog.js";
import { CAPABILITY, isCapability, request, stream, subscribe, type Capability, type Label } from "./define.js";
import { dispatch, type Approval, type Call } from "./dispatch.js";

const collect = async (items: AsyncIterable<unknown>) => {
  const out: unknown[] = [];
  for await (const item of items) out.push(item);
  return out;
};

const signal = () => new AbortController().signal;

/** Dispatches a call to `capability`, failing the test if it asks for approval. */
const open = (capability: Capability, input: unknown, signal: AbortSignal, options: Partial<Call> = {}) =>
  dispatch({
    capabilities: catalog({ it: capability }),
    name: "it",
    input,
    inputLabels: new Set(),
    approve: async () => assert.fail("asked for approval"),
    onLabels: () => {},
    signal,
    ...options,
  });

test("open: a request yields its validated result once", async () => {
  const add = request({
    description: "Add",
    effect: "none",
    input: z.object({ a: z.number(), b: z.number() }),
    output: z.object({ sum: z.number() }),
    binding: (_, { a, b }) => ({ sum: a + b }),
  });
  assert.deepEqual(await collect(open(add, { a: 2, b: 3 }, signal())), [{ sum: 5 }]);
  await assert.rejects(collect(open(add, { a: "x" }, signal())));
});

test("open: a request without output yields undefined once", async () => {
  const ping = request({ description: "Ping", effect: "none", binding: () => {} });
  assert.deepEqual(await collect(open(ping, undefined, signal())), [undefined]);
});

test("open: a stream yields each validated item", async () => {
  const count = stream({
    description: "Count",
    output: z.number(),
    binding: async function* () {
      yield 1;
      yield 2;
    },
  });
  assert.deepEqual(await collect(open(count, undefined, signal())), [1, 2]);
});

test("factories brand their capability, and only reads may stream or subscribe", () => {
  const s = stream({ description: "S", output: z.number(), binding: async function* () {} });
  assert.equal(isCapability(s), true);
  assert.equal(s.effect, "none");
  assert.equal(isCapability({ kind: "request", binding: () => {} }), false);
  assert.equal(isCapability({ [Symbol("a-jit.capability")]: true }), false);
  // Another copy of a-jit marks its capabilities with the same registered symbol.
  assert.equal(isCapability({ [Symbol.for("a-jit.capability")]: true }), true);
  assert.equal(CAPABILITY, Symbol.for("a-jit.capability"));
});

test("open: a subscription yields emitted events until aborted, then tears down", async () => {
  let torndown = false;
  const events = subscribe({
    description: "Events",
    output: z.string(),
    binding: ({ emit }) => {
      emit("a");
      emit("b");
      return () => {
        torndown = true;
      };
    },
  });
  const controller = new AbortController();
  const out: unknown[] = [];
  for await (const item of open(events, undefined, controller.signal)) {
    out.push(item);
    if (out.length === 2) controller.abort();
  }
  assert.deepEqual(out, ["a", "b"]);
  assert.equal(torndown, true);
});

/** Runs a capability with `options`, and reports what was asked and whether the binding ran. */
const attempt = async (
  def: { effect: Capability["effect"]; external?: boolean },
  { labels = [], approved = true }: { labels?: Label[]; approved?: boolean } = {},
) => {
  const asked: Approval[] = [];
  const received: unknown[] = [];
  const capability = request({
    description: "It",
    input: z.object({ name: z.string().trim() }),
    ...def,
    binding: (_, input) => void received.push(input),
  });
  const error = await collect(
    open(capability, { name: " backup " }, signal(), {
      inputLabels: new Set(labels),
      approve: async (approval) => (asked.push(approval), approved),
    }),
  ).then(() => undefined, (err: Error) => err.message);
  return { asked, received, error };
};

test("dispatch: a caller can't use what isn't in its catalog", async () => {
  const ping = request({ description: "Ping", effect: "none", binding: () => {} });
  await assert.rejects(collect(open(ping, undefined, signal(), { name: "other" })), /Unknown capability "other"/);
});

test("dispatch: every change needs approval, and runs with exactly the input approved", async () => {
  for (const effect of ["mutating", "destructive"] as const) {
    const { asked, received } = await attempt({ effect });
    assert.equal(asked.length, 1, effect);
    assert.deepEqual(asked[0]!.input, { name: "backup" });
    assert.equal(received[0], asked[0]!.input);
  }
});

test("dispatch: a declined call never reaches the binding", async () => {
  const { received, error } = await attempt({ effect: "mutating" }, { approved: false });
  assert.deepEqual(received, []);
  assert.match(error!, /"it" was not approved/);
});

test("dispatch: invalid input fails without asking", async () => {
  const save = request({ description: "Save", effect: "mutating", input: z.number(), binding: () => {} });
  await assert.rejects(collect(open(save, "x", signal())), /expected number/);
});

test("dispatch: private data may only reach a local read without approval", async () => {
  const asks = async (external: boolean | undefined, labels: Label[]) =>
    (await attempt({ effect: "none", ...(external === undefined ? {} : { external }) }, { labels })).asked.length;
  assert.equal(await asks(true, ["private"]), 1);
  assert.equal(await asks(undefined, ["private"]), 1, "assumed external");
  assert.equal(await asks(false, ["private"]), 0);
  assert.equal(await asks(true, ["untrusted"]), 0);
  assert.equal(await asks(true, []), 0);
});

test("dispatch: a call cancelled while waiting for approval never runs", async () => {
  const controller = new AbortController();
  let ran = false;
  const save = request({ description: "Save", effect: "mutating", binding: () => void (ran = true) });
  const approve = async () => (controller.abort(), true);
  assert.deepEqual(await collect(open(save, undefined, controller.signal, { approve })), []);
  assert.equal(ran, false);
});

test("dispatch: reports labels before the first value", async () => {
  const log: unknown[] = [];
  const read = request({ description: "Read", effect: "none", labels: ["private"], output: z.number(), binding: () => 1 });
  for await (const value of open(read, undefined, signal(), { onLabels: (labels) => log.push(...labels) })) log.push(value);
  assert.deepEqual(log, ["private", 1]);
});
