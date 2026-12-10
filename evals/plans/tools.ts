import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planTools as realPlanTools } from "../../src/agent/plans.js";
import { programTools } from "../../src/agent/programs.js";
import type { Tool } from "../../src/agent/tool.js";
import type { Catalog } from "../../src/capabilities/catalog.js";
import { runTool } from "../../src/hosts/chat/openai.js";
import { liveCatalog, openHome } from "../../src/programs/program.js";
import { stubCatalog, type Call } from "./fixtures.js";

// The agent's real tools, run_plan and submit_program, over the example
// definitions running on fixtures. Each episode gets a fresh home for its
// programs. Every run_plan call is recorded as an attempt. The model sees
// exactly what the tools return, which withholds values from private
// definitions.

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
  /** The first attempt that ran, if any. */
  succeeded?: Attempt;
};

const RUN_TIMEOUT_MS = 20_000;

/** The tools to show the model, and how to call them. */
export type PlanTools = {
  tools: Tool[];
  call: (name: string, rawArgs: string) => Promise<string>;
  /** Deletes the episode's home. */
  close: () => Promise<void>;
};

const parse = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

export async function planTools(definitions: Catalog, session: Session): Promise<PlanTools> {
  let attempt: Attempt | undefined;
  const home = await mkdtemp(join(tmpdir(), "a-jit-eval-"));
  const { store } = await openHome(home);
  // Programs appear in it as they're saved.
  const live = liveCatalog(stubCatalog(definitions, (call) => attempt?.calls.push(call)), store.capabilities);

  const [runPlan] = realPlanTools({
    capabilities: live,
    timeoutMs: RUN_TIMEOUT_MS,
    approve: async ({ name, reasons }) => {
      attempt?.approvals.push({ name, reasons });
      return true;
    },
  });
  const [submit] = programTools(store, definitions, () => new Set());
  const tools = [submit!, runPlan!];

  const submitProgram = async (rawArgs: string) => {
    const content = await runTool(tools, "submit_program", rawArgs);
    const args = (parse(rawArgs) ?? {}) as { name?: unknown; source?: unknown };
    const result = parse(content) as Record<string, any>;
    const errors = result.ok ? [] : typeof result.error === "string" ? [result.error] : (result.errors as string[]);
    session.programs.push({ name: String(args.name), ok: !!result.ok, errors, source: String(args.source) });
    return content;
  };

  return {
    tools,
    close: () => rm(home, { recursive: true, force: true }),
    async call(name, rawArgs) {
      if (name === "submit_program") return submitProgram(rawArgs);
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

export const newSession = (): Session => ({ attempts: [], programs: [] });
