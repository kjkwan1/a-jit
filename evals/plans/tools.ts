import { planTools as realPlanTools } from "../../src/agent/plans.js";
import { tool, type Tool } from "../../src/agent/tool.js";
import type { Catalog } from "../../src/capabilities/catalog.js";
import type { Capability } from "../../src/capabilities/define.js";
import { runTool } from "../../src/hosts/chat/openai.js";
import { stubCatalog, type Call } from "./fixtures.js";
import { ProgramArgs, submitProgram } from "./programs.js";

// The agent's tools as the eval gives them: the real run_plan, over the
// example definitions running on fixtures, and a stand-in submit_program
// (programs.ts) until the programs work lands. Every run_plan call is
// recorded as an attempt. The model sees what the real tool returns, which
// withholds values from private definitions.

/** One run_plan call, as the eval scores it. */
export type Attempt = {
  plan: unknown;
  /** Didn't parse as a plan at all. */
  invalid: boolean;
  /** Sent as a JSON string, which run_plan rejects. */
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

const RUN_TIMEOUT_MS = 20_000;

/** The tools to show the model, and how to call them. */
export type PlanTools = { tools: Tool[]; call: (name: string, rawArgs: string) => Promise<string> };

const parse = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

export function planTools(definitions: Catalog, session: Session): PlanTools {
  let attempt: Attempt | undefined;
  // One catalog for the whole episode, so programs appear in it as they're submitted.
  const live = new Map<string, Capability>(stubCatalog(definitions, (call) => attempt?.calls.push(call)));

  const [runPlan] = realPlanTools({
    capabilities: live,
    timeoutMs: RUN_TIMEOUT_MS,
    approve: async ({ name, reasons }) => {
      attempt?.approvals.push({ name, reasons });
      return true;
    },
  });

  const submit = tool({
    name: "submit_program",
    description:
      "Save a JavaScript program that turns one shape into another, for use in plans as \"home.<name>\". " +
      "Checks its schemas and that the source loads. On failure, returns the errors; fix them and submit again.",
    input: ProgramArgs,
    run: (args) => {
      const result = submitProgram(args, (name) => definitions.has(name));
      session.programs.push({ name: args.name, ok: result.ok, errors: result.ok ? [] : result.errors, source: args.source });
      if (!result.ok) return { ok: false, errors: result.errors };
      live.set(result.name, result.capability);
      session.sources.set(result.name, args);
      return { ok: true, name: result.name };
    },
  });
  const tools = [submit, runPlan!];

  return {
    tools,
    async call(name, rawArgs) {
      if (name !== "run_plan") return runTool(tools, name, rawArgs);

      const plan = (parse(rawArgs) as { plan?: unknown } | undefined)?.plan;
      attempt = {
        plan,
        invalid: false,
        stringified: typeof plan === "string",
        compiled: false,
        ran: false,
        errors: [],
        calls: [],
        approvals: [],
      };
      session.attempts.push(attempt);
      const content = await runTool(tools, name, rawArgs);
      const result = parse(content) as Record<string, any>;

      if (typeof result.error === "string") {
        attempt.invalid = true;
        attempt.errors = [result.error];
      } else if (result.ok) {
        attempt.compiled = attempt.ran = true;
        attempt.value = result.value;
        session.succeeded ??= attempt;
      } else if (result.stage === "compile") {
        attempt.errors = result.errors;
      } else {
        attempt.compiled = true;
        attempt.errors = [[result.step, result.capability, result.kind, result.message].filter(Boolean).join(": ")];
      }
      attempt = undefined;
      return content;
    },
  };
}

export const newSession = (): Session => ({ attempts: [], programs: [], sources: new Map() });
