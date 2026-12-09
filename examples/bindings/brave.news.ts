import 'dotenv/config';

import { z } from "zod";
import { request } from "a-jit";

function getApiKey(): string {
  const k = process.env.BRAVE_SEARCH_API_KEY;
  if (!k) {
    throw new Error("BRAVE_SEARCH_API_KEY environment variable is not set");
  }

  return k;
}

const URL = "https://api.search.brave.com/res/v1/news/search"

const Content = z.object({
  type: z.string().optional(),
  title: z.string(),
  url: z.string(),
  description: z.string().optional(),
  age: z.string().optional(),
  page_age: z.string().optional(),
  page_fetched: z.string().optional(),
  profile: z.object({
    name: z.string(),
    url: z.string(),
    long_name: z.string().optional(),
    img: z.string().optional(),
  }).optional(),
  breaking: z.boolean().optional(),
  thumbnail: z.object({
    src: z.string(),
    original: z.string().optional(),
  })
})

const Output = z.object({
  type: z.string(),
  query: z.object({
    original: z.string(),
    altered: z.string().optional(),
    cleaned: z.string().optional()
  }),
  results: z.array(Content)
})

export default request({
  description: "Search Brave's LLM context API",
  effect: "none",
  external: true,
  input: z.object({
    q: z.string().describe("The search query"),
    country: z.string().optional().describe("The country code for the search context"),
    search_lang: z.string().optional().describe("The language code for the search context"),
    ui_lang: z.string().optional().describe("The language code for the UI"),
    count: z.number().optional().describe("The number of results to return"),
    offset: z.number().optional().describe("The offset for the results"),
    safesearch: z.enum(["off", "moderate", "strict"]).optional().describe("The safe search level"),
    spellcheck: z.boolean(),
    freshness: z.enum(["pd", "pw", "pm", "py"]).optional().describe("The freshness of the results"),
    text_decorations: z.boolean().optional().describe("Whether to include text decorations in the results"),
    result_filter: z.enum([
      "discussions",
      "faq",
      "infobox",
      "news",
      "query",
      "videos",
      "web",
      "locations"
    ]).optional().describe("The type of results to return")
  }),
  output: Output,
  binding: async ({ signal }, input) => {
    const response = await fetch(URL, {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'Accept-Encoding': 'gzip',
        'X-Subscription-Token': getApiKey(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
      signal
    });

    if (!response.ok) {
      throw new Error(`Brave Search API request failed with status ${response.status}`);
    }

    const data = await response.json();
    return data;
  }
})
