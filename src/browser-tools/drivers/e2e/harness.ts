// Copied next to e2e.config.ts in the agent's workspace, which imports it.
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { openai } from "@ai-sdk/openai";
import { wrapLanguageModel } from "ai";
import { appendFileSync } from "node:fs";
import { z } from "zod";

export const E2EProviderSchema = z.enum(["openai", "anthropic", "google"]);

export const E2E_SETUP_VARIABLE = "QA_BENCH_E2E";
export const E2E_VISIT_FILE = ".qa-bench-fixture-visit";

const E2ESetupSchema = z.object({
  targetUrl: z.string(),
  /** A Browserbase broker URL; without it e2e launches local Chromium. */
  broker: z.string().optional(),
  model: z.object({
    provider: E2EProviderSchema,
    id: z.string(),
  }),
  journal: z.string(),
  credentials: z.record(
    z.string(),
    z.object({ username: z.string(), password: z.string() }),
  ),
});

export type E2ESetup = z.infer<typeof E2ESetupSchema>;
export type E2EModel = E2ESetup["model"];

export function readE2ESetup() {
  const setup = process.env[E2E_SETUP_VARIABLE];
  if (!setup) throw new Error(`${E2E_SETUP_VARIABLE} is not set.`);
  return E2ESetupSchema.parse(JSON.parse(setup));
}

/** Appends each call's token usage to `journal`, so the run's cost includes e2e's model. */
export function meteredModel({ provider, id }: E2EModel, journal: string) {
  const endpoint = process.env.GOOGLE_GEMINI_BASE_URL;
  const providers = {
    openai,
    // Claude Code uses the gateway's CLI endpoint. The AI SDK appends /messages itself.
    anthropic: createAnthropic({
      baseURL:
        process.env.ANTHROPIC_BASE_URL ===
        "https://ai-gateway.vercel.sh/claude-code"
          ? "https://ai-gateway.vercel.sh/v1"
          : undefined,
    }),
    google: createGoogleGenerativeAI({
      apiKey: process.env.GEMINI_API_KEY,
      // agy adds the API version to the endpoint, the Google SDK expects it here.
      baseURL: endpoint ? `${endpoint.replace(/\/$/, "")}/v1beta` : undefined,
    }),
  };
  return wrapLanguageModel({
    model: providers[provider](id),
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate }) => {
        const result = await doGenerate();
        appendFileSync(
          journal,
          `${JSON.stringify({ provider, model: id, usage: result.usage })}\n`,
        );
        return result;
      },
    },
  });
}
