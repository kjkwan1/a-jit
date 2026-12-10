import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Catalog } from "../../src/capabilities/catalog.js";
import { toViews } from "../../src/capabilities/view.js";
import { toOpenAITool } from "../../src/hosts/chat/openai.js";
import type { ChatModel } from "./model.js";
import { buildSystemPrompt, type PromptOptions } from "./prompt.js";
import type { Task } from "./tasks.js";
import { newSession, planTools, type Attempt, type ProgramSubmission } from "./tools.js";

/**
 * How an episode ended.
 * - ran: a plan compiled and ran on the fixtures.
 * - answered: the model replied in words without a plan that ran.
 * - out_of_attempts: it used up its run_plan attempts.
 * - out_of_turns: it kept calling tools (e.g. only submit_program) without finishing.
 * - error: the endpoint failed.
 */
export type Outcome = "ran" | "answered" | "out_of_attempts" | "out_of_turns" | "error";

export type EpisodeResult = {
  task: string;
  kind: Task["kind"];
  trial: number;
  outcome: Outcome;
  /** Whether it did what was asked. */
  passed: boolean;
  /** run_plan calls made. */
  attempts: number;
  /** Which run_plan call first compiled, counting from 1. */
  compiledAt?: number;
  /** Which run_plan call first ran. */
  ranAt?: number;
  programs: ProgramSubmission[];
  /** Problems the task's check found in the plan that ran. */
  problems: string[];
  /** Every run_plan call, with its errors. */
  attemptLog: Omit<Attempt, "calls" | "value">[];
  /** Tool calls the model sent for tools that don't exist, or with arguments that weren't JSON. */
  badToolCalls: number;
  turns: number;
  promptTokens: number;
  completionTokens: number;
  ms: number;
  finalText?: string;
  error?: string;
  transcript: ChatCompletionMessageParam[];
};

export type EpisodeOptions = {
  model: ChatModel;
  definitions: Catalog;
  task: Task;
  trial?: number;
  /** run_plan calls allowed. */
  maxAttempts: number;
  /** Model turns allowed. */
  maxTurns: number;
  prompt?: PromptOptions;
};

export async function runEpisode({ model, definitions, task, trial = 0, maxAttempts, maxTurns, prompt }: EpisodeOptions): Promise<EpisodeResult> {
  const started = Date.now();
  const session = newSession();
  const { tools, call: callTool, close } = await planTools(definitions, session);
  const openAITools = tools.map(toOpenAITool);
  const transcript: ChatCompletionMessageParam[] = [
    { role: "system", content: buildSystemPrompt(toViews(definitions), prompt) },
    { role: "user", content: task.prompt },
  ];

  let outcome: Outcome = "out_of_turns";
  let turns = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let badToolCalls = 0;
  let finalText: string | undefined;
  let error: string | undefined;

  try {
    episode: while (turns < maxTurns) {
      turns++;
      const turn = await model.complete(transcript, openAITools);
      promptTokens += turn.promptTokens;
      completionTokens += turn.completionTokens;
      const { message } = turn;
      const calls = (message.tool_calls ?? []).filter((c) => c.type === "function");
      transcript.push({ role: "assistant", content: message.content, ...(calls.length ? { tool_calls: calls } : {}) });

      if (!calls.length) {
        finalText = message.content ?? "";
        outcome = "answered";
        break;
      }
      for (const call of calls) {
        const content = await callTool(call.function.name, call.function.arguments);
        if (/^\{"error":"(Unknown tool|Arguments are not valid JSON)/.test(content)) badToolCalls++;
        transcript.push({ role: "tool", tool_call_id: call.id, content });
        if (session.succeeded) {
          outcome = "ran";
          break episode;
        }
        if (session.attempts.length >= maxAttempts) {
          outcome = "out_of_attempts";
          break episode;
        }
      }
    }
  } catch (err) {
    outcome = "error";
    error = err instanceof Error ? err.message : String(err);
  } finally {
    await close();
  }

  const { attempts, succeeded } = session;
  const compiledAt = attempts.findIndex((a) => a.compiled) + 1 || undefined;
  const ranAt = succeeded ? attempts.indexOf(succeeded) + 1 : undefined;
  const problems = succeeded ? task.check(succeeded, session) : [];

  // A branching task is also right when no plan ran and nothing changed.
  const changed = attempts.some((a) => a.calls.some((c) => task.noChange?.includes(c.name)));
  const passed =
    (outcome === "ran" && !problems.length) || (task.kind === "branching" && outcome === "answered" && !changed);

  return {
    task: task.id,
    kind: task.kind,
    trial,
    outcome,
    passed,
    attempts: attempts.length,
    ...(compiledAt ? { compiledAt } : {}),
    ...(ranAt ? { ranAt } : {}),
    programs: session.programs,
    problems,
    attemptLog: attempts.map(({ calls: _c, value: _v, ...rest }) => rest),
    badToolCalls,
    turns,
    promptTokens,
    completionTokens,
    ms: Date.now() - started,
    ...(finalText === undefined ? {} : { finalText }),
    ...(error === undefined ? {} : { error }),
    transcript,
  };
}
