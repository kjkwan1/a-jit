import { z } from "zod";
import type { Catalog } from "../capabilities/catalog.js";
import type { Label } from "../capabilities/define.js";
import type { Approve } from "../capabilities/dispatch.js";
import { compile, StepError, unlabelled } from "../invokables/invokable.js";
import { explainPlan, PlanSchema, uses, type Plan } from "../invokables/plan.js";
import { print } from "../schemas/print.js";
import { tool } from "./tool.js";

/** A plan waits for approvals, so it gets long enough for the user to answer them. */
export const RUN_PLAN_TIMEOUT_MS = 10 * 60_000;

/**
 * Whether the agent may see values from a capability. Until permissions exist,
 * this is the default: everything except `private` data.
 */
export const canRead = (capabilities: Catalog, name: string): boolean =>
  !capabilities.get(name)?.labels?.includes("private");

/** What happened, in full. Hosts show it to the user, who always sees more than the agent. */
export type PlanReport =
  | { ok: true; plan: Plan; value: unknown; labels: Label[] }
  | { ok: false; plan: Plan; error: string };

export type PlanToolOptions = {
  capabilities: Catalog;
  /** Asks the user. The same approval flow components use. */
  approve: Approve;
  /** Shows the full outcome to the user, including what the agent may not read. */
  show?: (report: PlanReport) => void;
  timeoutMs?: number;
};

/**
 * `run_plan`: the agent writes a plan as data, and the host compiles it,
 * asks for approvals and runs it. A plan that doesn't compile returns its
 * errors without running anything.
 *
 * If the plan uses a capability the agent can't read, it gets the outcome, the
 * result's shape and labels and the failing step, but no value or message.
 */
export const planTools = ({ capabilities, approve, show, timeoutMs = RUN_PLAN_TIMEOUT_MS }: PlanToolOptions) => [
  tool({
    name: "run_plan",
    description:
      "Run a plan: capabilities combined with use, pipe, all and each. The plan is checked first: every capability must exist, " +
      "fixed inputs must be valid and each step's output must fit the next step's input. " +
      'If it doesn\'t compile, returns stage "compile" with every error and runs nothing; fix them and submit again. ' +
      "Steps that change something ask the user to approve their exact input on the page. " +
      'Returns the value, or stage "run" with the failing step and why.',
    // Wrapped, because function-calling APIs want an object at the top.
    input: z.object({ plan: PlanSchema.describe("The plan to run.") }),
    explainInvalid: (args) =>
      typeof args === "object" && args !== null && "plan" in args ? explainPlan(args.plan) : [],
    run: async ({ plan }, { signal }) => {
      const compiled = compile(plan, capabilities);
      if (!compiled.ok) return { ok: false, stage: "compile", errors: compiled.errors };

      const { invokable } = compiled;
      // A plan starts with nothing, so whatever needs input at the start must have it fixed.
      if (invokable.accepts.some((shape) => !shape.optional)) {
        return {
          ok: false,
          stage: "compile",
          errors: ["plan: it starts with a step that needs input, but a plan starts with none. Give that step a fixed input."],
        };
      }
      const readable = uses(plan).every((name) => canRead(capabilities, name));
      const withheld = "Withheld: this plan uses data you may not read. The user can see it.";
      const limit = new AbortController();
      const timer = setTimeout(() => limit.abort(), timeoutMs);

      try {
        const { value, labels } = await invokable.invoke(unlabelled(), {
          approve,
          signal: AbortSignal.any([signal, limit.signal]),
        });
        show?.({ ok: true, plan, value, labels: [...labels] });
        const outcome = { ok: true, effect: invokable.effect, labels: [...labels] };
        return readable ? { ...outcome, value } : { ...outcome, shape: invokable.gives ? print(invokable.gives.schema) : null, value: withheld };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        show?.({ ok: false, plan, error: message });
        if (signal.aborted || limit.signal.aborted) {
          return { ok: false, stage: "run", kind: limit.signal.aborted ? "timed out" : "cancelled" };
        }
        if (!(err instanceof StepError)) return { ok: false, stage: "run", kind: "failed", ...(readable && { message }) };
        // A declined step's message is the host's own, and says how to get it approved.
        const visible = readable || err.kind === "declined";
        return {
          ok: false,
          stage: "run",
          step: err.at,
          ...(err.capability && { capability: err.capability }),
          kind: err.kind,
          message: visible ? message : withheld,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  }),
];
