import { z } from "zod";
import type { Catalog } from "../../src/capabilities/catalog.js";
import type { Capability } from "../../src/capabilities/define.js";
import { tool, type Tool } from "../../src/agent/tool.js";
import { compile, unlabelled } from "../../src/invokables/invokable.js";
import { PlanSchema, type Plan } from "../../src/invokables/plan.js";
import { stubCatalog, type Call } from "./fixtures.js";
import { ProgramArgs, submitProgram } from "./programs.js";

// Stand-ins for the agent's run_plan and submit_program tools, which are being
// built alongside this harness. They return what the agent would get, with `r`
// on everything: compile errors verbatim, then the value or the run's error.
// When the real tools land, build them here instead and keep `Session`.

const RUN_TIMEOUT_MS = 20_000;

/** One run_plan call, as the eval scores it. */
export type Attempt = {
  plan: unknown;
  /** Didn't parse as a plan at all. */
  invalid: boolean;
  /** Sent as a JSON string. Accepted here, but the real run_plan rejects it. */
  stringified: boolean;
  compiled: boolean;
  ran: boolean;
  errors: string[];
  /** Definitions the run called, with their inputs. */
  calls: Call[];
  /** Approvals the run asked for. The eval says yes to all of them. */
  approvals: { name: string; reasons: string[] }[];
  value?: unknown;
};

export type ProgramSubmission = { name: string; ok: boolean; errors: string[]; source: string };

/** What one model's attempt at one task has done so far. */
export type Session = {
  attempts: Attempt[];
  programs: ProgramSubmission[];
  /** Programs that were accepted, by full name, as the plan would use them. */
  sources: Map<string, ProgramArgs>;
  /** The first attempt that ran, if any. */
  succeeded?: Attempt;
};

const PlanArgs = z.object({
  plan: z
    .unknown()
    .describe('The plan, as a JSON object such as {"pipe": [{"use": "a.b", "take": {"next": true}}, {"use": "c.d"}]}.'),
});

/** Local models often send nested JSON as a string. */
const unwrap = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

export function planTools(definitions: Catalog, session: Session): Tool[] {
  const programs = new Map<string, Capability>();
  const catalogWith = (extra: Map<string, Capability>): Catalog => new Map([...extra, ...programs]);

  const runPlan = async (raw: unknown) => {
    const plan = unwrap(raw);
    const stringified = typeof raw === "string";
    const attempt: Attempt = { plan, invalid: false, stringified, compiled: false, ran: false, errors: [], calls: [], approvals: [] };
    session.attempts.push(attempt);

    const parsed = PlanSchema.safeParse(plan);
    if (!parsed.success) {
      attempt.invalid = true;
      attempt.errors = [`This isn't a plan:\n${z.prettifyError(parsed.error)}`];
      return { ok: false, stage: "compile", errors: attempt.errors };
    }

    const stubs = stubCatalog(definitions, (call) => attempt.calls.push(call));
    const result = compile(parsed.data as Plan, catalogWith(stubs));
    if (!result.ok) {
      attempt.errors = result.errors;
      return { ok: false, stage: "compile", errors: result.errors };
    }
    // compile() doesn't check the top level: a plan starts with no input.
    if (result.invokable.accepts.some((shape) => !shape.optional)) {
      attempt.errors = ["plan: it starts with a step that needs input, but a plan starts with none. Give that step a fixed input."];
      return { ok: false, stage: "compile", errors: attempt.errors };
    }
    attempt.compiled = true;

    try {
      const { value } = await result.invokable.invoke(unlabelled(), {
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
        approve: async ({ name, reasons }) => {
          attempt.approvals.push({ name, reasons });
          return true;
        },
      });
      attempt.ran = true;
      attempt.value = value;
      session.succeeded ??= attempt;
      return { ok: true, effect: result.invokable.effect, value: value ?? null };
    } catch (err) {
      attempt.errors = [err instanceof Error ? err.message : String(err)];
      return { ok: false, stage: "run", errors: attempt.errors };
    }
  };

  return [
    tool({
      name: "submit_program",
      description:
        "Save a JavaScript program that turns one shape into another, for use in plans as \"home.<name>\". " +
        "Checks its schemas and that the source loads. On failure, returns the errors; fix them and submit again.",
      input: ProgramArgs,
      run: (args) => {
        const result = submitProgram(args, (name) => definitions.has(name));
        session.programs.push({ name: args.name, ok: result.ok, errors: result.ok ? [] : result.errors, source: args.source });
        if (!result.ok) return { ok: false, errors: result.errors };
        programs.set(result.name, result.capability);
        session.sources.set(result.name, args);
        return { ok: true, name: result.name };
      },
    }),
    tool({
      name: "run_plan",
      description:
        "Compile a plan and run it. Changes are approved by the user before they run. " +
        "Returns the result's value, or the errors and the stage that failed (\"compile\" or \"run\"); fix them and send the plan again.",
      input: PlanArgs,
      run: ({ plan }) => runPlan(plan),
    }),
  ];
}

export const newSession = (): Session => ({ attempts: [], programs: [], sources: new Map() });
