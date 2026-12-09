import { z } from "zod";
import { request } from "a-jit";

const ENDPOINT = "https://api.search.brave.com/res/v1/news/search";

type BraveNews = {
  results?: {
    title: string;
    url: string;
    description?: string;
    age?: string;
    breaking?: boolean;
    profile?: { name?: string };
  }[];
};

function getApiKey(): string {
  const key = process.env.BRAVE_SEARCH_API_KEY;
  if (!key) throw new Error("BRAVE_SEARCH_API_KEY environment variable is not set");
  return key;
}

/** Drops javascript: and other links that aren't web pages. */
const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

export default request({
  description: "Search recent news articles",
  effect: "none",
  external: true, // the query is sent to Brave
  labels: ["untrusted"], // titles and summaries are written by strangers
  input: z.object({
    query: z.string().min(1).max(400),
    count: z.number().int().min(1).max(50).default(20),
    freshness: z
      .enum(["day", "week", "month", "year"])
      .optional()
      .describe("Only articles from the past day, week, month or year"),
  }),
  output: z.object({
    articles: z.array(
      z.object({
        title: z.string(),
        url: z.string(),
        source: z.string().describe("Publisher name"),
        summary: z.string(),
        age: z.string().describe('Ready to display, such as "3 hours ago". May be empty'),
        breaking: z.boolean(),
      }),
    ),
  }),
  binding: async ({ signal }, { query, count, freshness }) => {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Subscription-Token": getApiKey(),
      },
      body: JSON.stringify({
        q: query,
        count,
        spellcheck: true,
        ...(freshness && { freshness: `p${freshness[0]}` }), // Brave expects pd, pw, pm or py
      }),
      signal,
    });
    if (!response.ok) throw new Error(`Brave Search responded with ${response.status}`);

    const { results = [] } = (await response.json()) as BraveNews;
    return {
      articles: results
        .filter((r) => isWebUrl(r.url))
        .map((r) => ({
          title: r.title,
          url: r.url,
          source: r.profile?.name ?? new URL(r.url).hostname,
          summary: r.description ?? "",
          age: r.age ?? "",
          breaking: r.breaking ?? false,
        })),
    };
  },
});
