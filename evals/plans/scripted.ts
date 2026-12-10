import type { ChatCompletionMessage, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { ChatModel } from "./model.js";

/** A step of a scripted model: a tool call with its arguments, or a reply in words. */
export type ScriptStep = { call: string; args: unknown } | { say: string };

/**
 * A model that plays back fixed steps, one per turn, whatever it is told.
 * Lets the harness be tested, and each task be shown solvable, without an endpoint.
 */
export function scriptedModel(steps: ScriptStep[], seen: ChatCompletionMessageParam[][] = []): ChatModel {
  let i = 0;
  return {
    name: "scripted",
    async complete(messages) {
      seen.push([...messages]);
      const step = steps[i++] ?? { say: "Done." };
      const message: ChatCompletionMessage =
        "say" in step
          ? { role: "assistant", content: step.say, refusal: null }
          : {
              role: "assistant",
              content: null,
              refusal: null,
              tool_calls: [
                {
                  id: `call_${i}`,
                  type: "function",
                  function: { name: step.call, arguments: typeof step.args === "string" ? step.args : JSON.stringify(step.args) },
                },
              ],
            };
      return { message, promptTokens: 0, completionTokens: 0 };
    },
  };
}
