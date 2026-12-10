import OpenAI from "openai";
import type {
  ChatCompletionFunctionTool,
  ChatCompletionMessage,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";

/** One model turn: what it said and called, and what it cost. */
export type Turn = { message: ChatCompletionMessage; promptTokens: number; completionTokens: number };

/** Anything that can take the next turn of a chat with tools: a real endpoint, or a script in tests. */
export type ChatModel = {
  name: string;
  complete(messages: ChatCompletionMessageParam[], tools: ChatCompletionFunctionTool[]): Promise<Turn>;
};

export type EndpointOptions = { baseURL: string; apiKey: string; model: string; temperature?: number; maxTokens: number };

/** A model behind any OpenAI-compatible endpoint: LM Studio, Ollama, llama.cpp, vLLM, OpenRouter and so on. */
export function endpointModel({ baseURL, apiKey, model, temperature, maxTokens }: EndpointOptions): ChatModel {
  const openai = new OpenAI({ baseURL, apiKey, timeout: 10 * 60_000, maxRetries: 2 });
  return {
    name: model,
    async complete(messages, tools) {
      const response = await openai.chat.completions.create({
        model,
        messages,
        tools,
        max_tokens: maxTokens,
        ...(temperature === undefined ? {} : { temperature }),
      });
      const message = response.choices[0]?.message;
      if (!message) throw new Error("The endpoint returned no message.");
      return {
        message,
        promptTokens: response.usage?.prompt_tokens ?? 0,
        completionTokens: response.usage?.completion_tokens ?? 0,
      };
    },
  };
}

/** The models an endpoint offers, for when none was named. */
export async function listModels(baseURL: string, apiKey: string): Promise<string[]> {
  const openai = new OpenAI({ baseURL, apiKey });
  return (await openai.models.list()).data.map((m) => m.id);
}
