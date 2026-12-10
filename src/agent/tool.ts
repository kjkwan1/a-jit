import { z } from "zod";

/**
 * A function the agent can call. `input` validates the model's arguments and
 * doubles as the JSON Schema it is shown; `run`'s return value is serialized
 * back to the model as the tool result.
 */
export type Tool<S extends z.ZodType = z.ZodType> = {
  name: string;
  description: string;
  input: S;
  run: (args: z.output<S>, context: ToolContext) => unknown;
  /**
   * Explains arguments that `input` rejects, when Zod's own message would be
   * vague, e.g. for a union. Returns one message per problem, or none to fall
   * back to Zod's.
   */
  explainInvalid?: (args: unknown) => string[];
};

/** `signal` aborts when the host cancels the call, e.g. the client went away. */
export type ToolContext = { signal: AbortSignal };

/** Erases the argument type so tools with different schemas fit in one list. */
export const tool = <S extends z.ZodType>(def: Tool<S>): Tool => def as unknown as Tool;

export type ToolOutcome = { ok: true; result: unknown } | { ok: false; error: string };

/**
 * Validates `args` and runs the tool. Never throws: invalid arguments and a
 * throwing tool come back as errors so the model can see what went wrong and
 * try again.
 */
export async function executeTool(t: Tool, args: unknown, signal: AbortSignal = new AbortController().signal): Promise<ToolOutcome> {
  const parsed = t.input.safeParse(args);
  if (!parsed.success) {
    const explained = t.explainInvalid?.(args) ?? [];
    const details = explained.length ? explained.map((line) => `✖ ${line}`).join("\n") : z.prettifyError(parsed.error);
    return { ok: false, error: `Invalid arguments:\n${details}` };
  }
  try {
    return { ok: true, result: (await t.run(parsed.data, { signal })) ?? { ok: true } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
