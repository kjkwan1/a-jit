import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { catalog } from "../capabilities/catalog.js";
import { request, stream } from "../capabilities/define.js";
import type { Approval, Approve } from "../capabilities/dispatch.js";
import { toOpenAITool } from "../hosts/chat/openai.js";
import { planTools, type PlanReport } from "./plans.js";
import { executeTool } from "./tool.js";

const File = z.object({ path: z.string() });

const setup = ({ answer = true, timeoutMs }: { answer?: boolean | Approve; timeoutMs?: number } = {}) => {
  const deleted: string[] = [];
  const asked: Approval[] = [];
  const shown: PlanReport[] = [];
  const capabilities = catalog({
    "files.list": request({
      description: "List",
      effect: "none",
      output: z.array(File),
      binding: () => [{ path: "a" }, { path: "b" }],
    }),
    "files.delete": request({
      description: "Delete",
      effect: "destructive",
      input: File,
      output: z.string(),
      binding: (_, { path }) => {
        deleted.push(path);
        return `deleted ${path}`;
      },
    }),
    "secrets.read": request({
      description: "Read a secret",
      effect: "none",
      external: false,
      labels: ["private"],
      output: z.object({ token: z.string() }),
      binding: () => ({ token: "hunter2" }),
    }),
    "secrets.broken": request({
      description: "Fails with private data in its message",
      effect: "none",
      external: false,
      labels: ["private"],
      output: z.string(),
      binding: () => {
        throw new Error("token hunter2 expired");
      },
    }),
    "text.long": request({
      description: "Long text",
      effect: "none",
      output: z.string(),
      binding: () => "much too long",
    }),
    "text.short": request({
      description: "Only short text",
      effect: "none",
      // A refinement has no JSON Schema form, so only running it can catch a long string.
      input: z.string().refine((s) => s.length < 5, "too long"),
      output: z.string(),
      binding: (_, text) => text,
    }),
    silent: stream({
      description: "Never says anything",
      output: z.number(),
      binding: async function* () {
        await new Promise(() => {});
      },
    }),
  });
  const approve: Approve =
    typeof answer === "function"
      ? answer
      : async (approval) => {
          asked.push(approval);
          return answer;
        };
  const [runPlan] = planTools({ capabilities, approve, show: (r) => shown.push(r), ...(timeoutMs && { timeoutMs }) });
  const run = async (plan: unknown, signal?: AbortSignal) => {
    const outcome = await executeTool(runPlan!, { plan }, signal);
    return (outcome.ok ? outcome.result : { error: outcome.error }) as any;
  };
  return { run, runPlan: runPlan!, deleted, asked, shown };
};

test("run_plan runs a plan and returns its value", async () => {
  const { run } = setup();
  assert.deepEqual(await run({ all: { files: { use: "files.list" }, short: { use: "text.short", input: "hi" } } }), {
    ok: true,
    effect: "none",
    labels: [],
    value: { files: [{ path: "a" }, { path: "b" }], short: "hi" },
  });
});

test("run_plan returns every compile error and runs nothing", async () => {
  const { run, deleted, asked } = setup();
  const result = await run({
    pipe: [{ use: "files.list" }, { each: { use: "files.delete" } }, { use: "nope" }, { use: "silent" }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "compile");
  assert.deepEqual(
    result.errors.map((e: string) => e.split(":")[0]),
    ["plan.pipe[2]", "plan.pipe[3]"],
  );
  assert.deepEqual([deleted, asked], [[], []]);
});

test("run_plan rejects a plan whose first step needs input it doesn't have", async () => {
  const { run, asked } = setup();
  const result = await run({ each: { use: "files.delete" } });
  assert.equal(result.stage, "compile");
  assert.match(result.errors[0], /needs input/);
  assert.deepEqual(asked, []);
});

test("run_plan rejects a plan that isn't one, saying what is wrong and where", async () => {
  const { run } = setup();
  assert.equal(
    (await run({ pipe: [{ use: "silent", take: { next: true }, within: 5 }] })).error,
    'Invalid arguments:\n✖ plan.pipe[0]: "within" goes inside take, as {"take": {"next": true, "within": 300000}}.',
  );
  assert.match((await run(undefined)).error, /plan: must be an object with one of "use"/);
  // Arguments without a plan fall back to Zod's message.
  const outcome = await executeTool(setup().runPlan, {});
  assert.match(outcome.ok ? "" : outcome.error, /Invalid arguments:\n✖ .*\n  → at plan/);
});

test("a change asks once for every item, with the exact inputs, and runs if approved", async () => {
  const { run, asked, deleted } = setup();
  const result = await run({ pipe: [{ use: "files.list" }, { each: { use: "files.delete" } }] });
  assert.deepEqual(result, { ok: true, effect: "destructive", labels: [], value: ["deleted a", "deleted b"] });
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.input, [{ path: "a" }, { path: "b" }]);
  assert.deepEqual(deleted, ["a", "b"]);
});

test("a declined change runs nothing and says which step and why", async () => {
  const { run, deleted } = setup({ answer: false });
  assert.deepEqual(await run({ use: "files.delete", input: { path: "a" } }), {
    ok: false,
    stage: "run",
    step: "plan",
    capability: "files.delete",
    kind: "declined",
    message: 'plan (files.delete) failed: "files.delete" was not approved.',
  });
  assert.deepEqual(deleted, []);
});

test("when the user can't be asked, the change is declined with the host's reason, even in a private plan", async () => {
  const { run, deleted } = setup({
    answer: async () => {
      throw new Error("No page is open to ask the user.");
    },
  });
  const result = await run({
    all: { secret: { use: "secrets.read" }, list: { use: "files.list" } },
  });
  assert.equal(result.ok, true, "reads alone never ask");
  const declined = await run({ pipe: [{ use: "secrets.read" }, { use: "files.delete", input: { path: "a" } }] });
  assert.equal(declined.kind, "declined");
  assert.match(declined.message, /No page is open/);
  assert.deepEqual(deleted, []);
});

test("values from private capabilities are withheld from the model but shown to the user", async () => {
  const { run, shown } = setup();
  const result = await run({ use: "secrets.read" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.labels, ["private"]);
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);
  // As Zod, like everything else the model reads about shapes.
  assert.equal(result.shape, "z.object({\n  token: z.string(),\n})");
  assert.deepEqual(shown, [{ ok: true, plan: { use: "secrets.read" }, value: { token: "hunter2" }, labels: ["private"] }]);
});

test("a private plan's failure names the step and kind, but not the message", async () => {
  const { run, shown } = setup();
  const result = await run({ all: { a: { use: "files.list" }, b: { use: "secrets.broken" } } });
  assert.equal(result.ok, false);
  assert.equal(result.step, "plan.all.b");
  assert.equal(result.capability, "secrets.broken");
  assert.equal(result.kind, "failed");
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);
  assert.match((shown[0] as { error: string }).error, /hunter2/);
});

test("failures say whether the input was invalid or a stream timed out", async () => {
  const { run } = setup();
  const invalid = await run({ pipe: [{ use: "text.long" }, { use: "text.short" }] });
  // Compiling catches what the schema shows; only the refinement is left to running.
  assert.equal(invalid.stage, "run");
  assert.equal(invalid.kind, "invalid");
  assert.match(invalid.message, /too long/);

  const timedOut = await run({ use: "silent", take: { next: true, within: 10 } });
  assert.equal(timedOut.kind, "timed out");
  assert.match(timedOut.message, /got 0 of at least 1 value within 10 ms/);
});

test("a plan stops when the call is cancelled or runs out of time", async () => {
  const pending = (_: Approval, signal: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) resolve(false);
      signal.addEventListener("abort", () => resolve(false));
    });

  const cancel = new AbortController();
  const waiting = setup({ answer: pending }).run({ use: "files.delete", input: { path: "a" } }, cancel.signal);
  cancel.abort();
  assert.deepEqual(await waiting, { ok: false, stage: "run", kind: "cancelled" });

  const slow = setup({ answer: pending, timeoutMs: 10 });
  assert.deepEqual(await slow.run({ use: "files.delete", input: { path: "a" } }), {
    ok: false,
    stage: "run",
    kind: "timed out",
  });
  assert.deepEqual(slow.deleted, []);
});

test("run_plan's schema is an object, as function-calling APIs require", () => {
  const { parameters } = toOpenAITool(setup().runPlan).function;
  assert.equal(parameters!.type, "object");
  assert.deepEqual(parameters!.required, ["plan"]);
});
