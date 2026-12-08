import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { catalog } from "../capabilities/catalog.js";
import { request, stream, subscribe } from "../capabilities/define.js";
import type { Label } from "../capabilities/define.js";
import type { Approval } from "../capabilities/dispatch.js";
import type { BridgeResponse } from "../protocol.js";
import { createBridge } from "./bridge.js";
import { createSandbox } from "./sandbox.js";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const id = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(id), resolve()), { once: true });
  });

const waitFor = async (predicate: () => boolean, timeoutMs = 1000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
};

const probe = { streamSignal: undefined as AbortSignal | undefined, torndown: false };

const capabilities = catalog({
  "math.add": request({
    description: "Add two numbers",
    effect: "none",
    input: z.object({ a: z.number(), b: z.number() }),
    output: z.object({ sum: z.number() }),
    binding: (_, { a, b }) => ({ sum: a + b }),
  }),
  "nas.name": request({
    description: "NAS name",
    effect: "none",
    labels: ["private"],
    output: z.string(),
    binding: () => "vault",
  }),
  "live.counter": stream({
    description: "Counts up",
    output: z.object({ n: z.number() }),
    binding: async function* (opts) {
      probe.streamSignal = opts.signal;
      let n = 0;
      while (!opts.signal.aborted) {
        yield { n: n++ };
        await sleep(5, opts.signal);
      }
    },
  }),
  "live.events": subscribe({
    description: "Emits events",
    output: z.object({ message: z.string() }),
    binding: ({ emit }) => {
      const id = setInterval(() => emit({ message: "hi" }), 5);
      return () => {
        clearInterval(id);
        probe.torndown = true;
      };
    },
  }),
});

// The contract is stored as-is: validateContract is tested on its own, and
// "ghost" checks what the bridge does if an entry's capability is missing.
const contract = {
  sum: { capability: "math.add", start: "demand", keep: "latest", input: { a: 2, b: 3 } },
  nas: { capability: "nas.name", start: "mount", keep: "latest" },
  counter: { capability: "live.counter", start: "mount", keep: "latest" },
  events: { capability: "live.events", start: "mount", keep: "all" },
  ghost: { capability: "math.nope", start: "demand", keep: "latest" },
} as const;

const setup = () => {
  const sandbox = createSandbox();
  sandbox.set("c", "", contract);
  sandbox.set("d", "", contract);
  const sent: BridgeResponse[] = [];
  const asked: Approval[] = [];
  const approve = async (approval: Approval) => (asked.push(approval), true);
  const bridge = createBridge(capabilities, sandbox.entry, (msg) => void sent.push(msg), approve, new Set<Label>());
  return { bridge, sent, asked };
};

const call = (id: number, key: string, input?: unknown) => ({ type: "call", id, component: "c", key, input });

test("request: streams one validated value, then done", async () => {
  const { bridge, sent } = setup();
  await bridge.handle(call(1, "sum"));
  assert.deepEqual(sent, [
    { type: "next", id: 1, data: { sum: 5 } },
    { type: "done", id: 1 },
  ]);
});

test("input replaces the entry's default input", async () => {
  const { bridge, sent } = setup();
  await bridge.handle(call(1, "sum", { a: 10, b: 1 }));
  assert.deepEqual(sent[0], { type: "next", id: 1, data: { sum: 11 } });
});

test("keys outside the contract, including prototype-chain ones, reply with an error", async () => {
  const { bridge, sent } = setup();
  for (const key of ["nope", "constructor", "__proto__", "toString"]) {
    await bridge.handle(call(1, key));
  }
  await bridge.handle({ type: "call", id: 2, component: "other", key: "sum" });
  assert.deepEqual(sent.map((s) => s.type), ["error", "error", "error", "error", "error"]);
  assert.match((sent[0] as { message: string }).message, /no contract entry "nope"/);
});

test("an entry whose capability is missing replies with an error", async () => {
  const { bridge, sent } = setup();
  await bridge.handle(call(1, "ghost"));
  assert.deepEqual(sent, [{ type: "error", id: 1, message: 'Unknown capability "math.nope".' }]);
});

test("invalid input replies with an error", async () => {
  const { bridge, sent } = setup();
  await bridge.handle(call(1, "sum", { a: "x" }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.type, "error");
});

test("stream: yields next messages, and cancel stops them without a done", async () => {
  const { bridge, sent } = setup();
  const pending = bridge.handle(call(1, "counter"));
  await waitFor(() => sent.length >= 2);
  await bridge.handle({ type: "cancel", id: 1 });
  await pending;

  assert.equal(probe.streamSignal!.aborted, true);
  assert.ok(sent.every((s) => s.type === "next"), JSON.stringify(sent));
  const count = sent.length;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, count, "no messages after cancel");
});

test("subscribe: close() tears the subscription down", async () => {
  const { bridge, sent } = setup();
  const pending = bridge.handle(call(1, "events"));
  await waitFor(() => sent.length >= 1);
  assert.deepEqual((sent[0] as { data: unknown }).data, { message: "hi" });
  bridge.close();
  await pending;
  assert.equal(probe.torndown, true);
});

test("reset cancels every call", async () => {
  const { bridge, sent } = setup();
  probe.torndown = false;
  const pending = [bridge.handle(call(1, "counter")), bridge.handle(call(2, "events"))];
  await waitFor(() => sent.some((s) => s.id === 1) && sent.some((s) => s.id === 2));
  await bridge.handle({ type: "reset" });
  await Promise.all(pending);
  assert.equal(probe.streamSignal!.aborted, true);
  assert.equal(probe.torndown, true);
});

test("cancelComponent cancels only that component's calls", async () => {
  const { bridge, sent } = setup();
  const ofC = bridge.handle(call(1, "counter"));
  const ofD = bridge.handle({ ...call(2, "counter"), component: "d" });
  await waitFor(() => sent.some((s) => s.id === 1) && sent.some((s) => s.id === 2));
  bridge.cancelComponent("c");
  await ofC;

  const before = sent.filter((s) => s.id === 2).length;
  await waitFor(() => sent.filter((s) => s.id === 2).length > before);
  assert.ok(!sent.some((s) => s.id === 1 && s.type !== "next"), "a cancelled call sends no done or error");
  bridge.close();
  await ofD;
});

test("malformed messages are ignored", async () => {
  const { bridge, sent } = setup();
  for (const junk of [null, 42, "call", {}, { type: "call" }, { type: "call", id: "1", component: "c", key: "sum" }, { type: "call", id: 1, component: "c", key: 7 }, { type: "call", id: 1, key: "sum" }]) {
    await bridge.handle(junk);
  }
  assert.equal(sent.length, 0);
});

test("after private data arrives, only input a component made itself needs approval", async () => {
  const { bridge, asked } = setup();
  await bridge.handle(call(1, "sum", { a: 9, b: 9 }));
  await bridge.handle(call(2, "nas"));
  await bridge.handle(call(3, "sum"));
  await bridge.handle(call(4, "sum", { a: 2, b: 3 })); // The contract's own input, sent explicitly.
  assert.equal(asked.length, 0);

  // From another component: they share a frame, so they share their labels.
  await bridge.handle({ ...call(5, "sum", { a: 9, b: 9 }), component: "d" });
  assert.deepEqual(asked.map((a) => a.input), [{ a: 9, b: 9 }]);
});

test("a reused id can't hide a running call, and a cancelled id is free at once", async () => {
  const { bridge, sent } = setup();
  const first = bridge.handle(call(1, "counter"));
  await waitFor(() => sent.length >= 1);
  const signal = probe.streamSignal!;
  await bridge.handle(call(1, "counter"));
  assert.equal(probe.streamSignal, signal, "the second call is ignored");

  await bridge.handle({ type: "reset" });
  assert.equal(signal.aborted, true);
  sent.length = 0;
  await bridge.handle(call(1, "sum"));
  assert.deepEqual(sent.map((s) => s.type), ["next", "done"]);
  await first;
});
