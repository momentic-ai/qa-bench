import path from "node:path";
import { parseArgs } from "node:util";

import {
  Browser,
  CLAUDE_MODELS,
  CODEX_MODELS,
  ClaudeModel,
  CodexModel,
  MO_EFFORTS,
  MoEffort,
} from "../../agents/types";
import {
  executionOptions,
  parseExecutionOptions,
} from "../../evals/execution-options";
import { parseRunIds } from "../../evals/report-files";
import { REPORTS_DIRECTORY } from "../../evals/scores";
import { DEFAULT_FIXTURE_ROOTS, FixtureRoots } from "../../fixtures/catalog";

export const DEFAULT_TIME_LIMIT_MS = 120 * 60_000;

export type FullAppOptions = {
  agent?: string;
  gradeOnly?: boolean;
  runIds: string[];
  fixtures?: string;
  fixtureRoots: FixtureRoots;
  concurrency?: number;
  maxConcurrentSubAgents?: number;
  timeLimitMs?: number;
  effort?: MoEffort;
  codexModel?: CodexModel;
  claudeModel?: ClaudeModel;
  outputDirectory: string;
  browser: Browser;
  preventCheating?: boolean;
  /** Records each browser and cuts a video clip per bug. */
  recordBugs?: boolean;
};

export type FullAppDefaults = {
  fixtureRoots?: FixtureRoots;
  outputDirectory?: string;
};

export function parseFullAppOptions(
  args: string[],
  defaults: FullAppDefaults = {},
  /** Caller-supplied agents, which take the Mo-only options. */
  extraAgentNames: readonly string[] = [],
): FullAppOptions {
  const { values } = parseArgs({
    args,
    options: {
      ...executionOptions,
      agent: { type: "string" },
      "max-concurrent-sub-agents": { type: "string" },
      effort: { type: "string" },
      model: { type: "string" },
      fixtures: { type: "string" },
      "fixtures-dir": { type: "string", multiple: true },
      "grade-only": { type: "boolean", default: false },
      "run-id": { type: "string", multiple: true },
      browser: { type: "string" },
      "prevent-cheating": { type: "boolean", default: false },
      "record-bugs": { type: "boolean", default: false },
    },
    strict: true,
  });
  const { concurrency, timeLimitMs, outputDirectory } =
    parseExecutionOptions(values);
  const moOptionsAgent =
    values.agent === "mo" || extraAgentNames.includes(values.agent ?? "");
  let maxConcurrentSubAgents: number | undefined;
  if (values["max-concurrent-sub-agents"] !== undefined) {
    maxConcurrentSubAgents = Number(values["max-concurrent-sub-agents"]);
    if (
      !Number.isSafeInteger(maxConcurrentSubAgents) ||
      maxConcurrentSubAgents < 1
    ) {
      throw new Error(
        "--max-concurrent-sub-agents must be a positive integer.",
      );
    }
    if (!moOptionsAgent) {
      throw new Error(
        "--max-concurrent-sub-agents is supported only with Mo agents; other agents have separate browser capacity limits.",
      );
    }
  }
  let effort: MoEffort | undefined;
  if (values.effort !== undefined) {
    if (!MO_EFFORTS.includes(values.effort as MoEffort))
      throw new Error(`--effort must be one of ${MO_EFFORTS.join(", ")}.`);
    if (!moOptionsAgent)
      throw new Error("--effort is supported only with Mo agents.");
    effort = values.effort as MoEffort;
  }
  let codexModel: CodexModel | undefined;
  let claudeModel: ClaudeModel | undefined;
  if (values.model !== undefined) {
    if (values.agent?.startsWith("codex-"))
      codexModel = parseModel(CODEX_MODELS, values.model);
    else if (values.agent?.startsWith("claude-"))
      claudeModel = parseModel(CLAUDE_MODELS, values.model);
    else throw new Error("--model applies only to Codex and Claude agents.");
  }
  if (values["prevent-cheating"]) {
    if (
      !values.agent?.startsWith("codex-") &&
      !values.agent?.startsWith("claude-") &&
      values.agent !== "browser-use"
    )
      throw new Error(
        "--prevent-cheating applies only to Codex, Claude and Browser Use agents.",
      );
    if (values["grade-only"])
      throw new Error(
        "--prevent-cheating applies to new runs, not --grade-only.",
      );
  }
  if (values["record-bugs"]) {
    const browserUse = values.agent === "browser-use";
    if (
      !values.agent?.startsWith("codex-") &&
      !values.agent?.startsWith("claude-") &&
      !browserUse
    )
      throw new Error(
        "--record-bugs applies only to Codex, Claude and Browser Use agents.",
      );
    if (values.agent?.endsWith("-e2e"))
      throw new Error("--record-bugs does not support e2e agents yet.");
    // Browser Use always uses a Browser Use Cloud browser.
    if (!browserUse && values.browser !== "local")
      throw new Error("--record-bugs needs --browser local for now.");
    if (values["grade-only"])
      throw new Error("--record-bugs applies to new runs, not --grade-only.");
  }
  if (values["run-id"] && !values["grade-only"])
    throw new Error(
      "--run-id selects saved runs to regrade with --grade-only.",
    );
  return {
    agent: values.agent,
    browser: parseBrowser(values.agent, values.browser),
    fixtures: values.fixtures,
    fixtureRoots: values["fixtures-dir"]
      ? [...new Set(values["fixtures-dir"].map((dir) => path.resolve(dir)))]
      : (defaults.fixtureRoots ?? DEFAULT_FIXTURE_ROOTS),
    concurrency,
    maxConcurrentSubAgents,
    timeLimitMs,
    effort,
    codexModel,
    claudeModel,
    ...(values["prevent-cheating"] ? { preventCheating: true } : {}),
    ...(values["record-bugs"] ? { recordBugs: true } : {}),
    outputDirectory:
      outputDirectory ?? defaults.outputDirectory ?? REPORTS_DIRECTORY,
    gradeOnly: values["grade-only"],
    runIds: parseRunIds(values["run-id"]),
  };
}

function parseModel<Model extends string>(
  models: readonly Model[],
  model: string,
) {
  const selected = models.find((candidate) => candidate === model);
  if (!selected)
    throw new Error(`--model must be one of ${models.join(", ")}.`);
  return selected;
}

function parseBrowser(
  agent: string | undefined,
  browser: string | undefined,
): Browser {
  if (browser === undefined) return "browserbase";
  if (
    ![
      "codex-playwright-mcp",
      "claude-playwright-mcp",
      "codex-agent-browser",
      "claude-agent-browser",
      "codex-e2e",
      "claude-e2e",
    ].includes(agent ?? "")
  )
    throw new Error("--browser applies only to Codex and Claude agents.");
  if (browser !== "browserbase" && browser !== "local")
    throw new Error("--browser must be browserbase or local.");
  return browser;
}
