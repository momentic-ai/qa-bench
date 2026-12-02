import { browserUseAgent } from "../../agents/browser-use/agent";
import { claudeAgent } from "../../agents/claude/claude-agent";
import { codexAgent } from "../../agents/codex/codex-agent";
import { devinQaAgent } from "../../agents/devin/qa-agent";
import { moAgent } from "../../agents/mo/mo-agent";
import { AgentReportReader } from "../../agents/report-reader";
import { EvalAgentDefinition } from "../../agents/types";
import { Agent, AgentSchema } from "../../evals/scores";
import { RUNNERS } from "../../grading/grade-fixture";
import { FullAppOptions } from "./options";

/**
 * An agent supplied by the caller of runFullAppCli, selected by its key with
 * --agent. Reports are saved and read under that key, so it must equal the
 * definition's reportSubdirectory and the reader's reportDirectory.
 */
export type ExtraAgent = {
  create(
    options: FullAppOptions,
  ): EvalAgentDefinition | Promise<EvalAgentDefinition>;
  /** Reads the reports the agent saves, for grading. */
  reader: AgentReportReader;
};
export type ExtraAgents = Readonly<Record<string, ExtraAgent>>;

/** Selects a built-in agent or one of extraAgents by --agent. */
export function selectFullAppAgent(
  options: FullAppOptions,
  extraAgents: ExtraAgents,
) {
  const name = options.agent;
  if (name !== undefined && Object.hasOwn(extraAgents, name)) {
    const extra = extraAgents[name];
    return {
      name,
      reader: extra.reader,
      create: () => extra.create(options),
    };
  }
  const agent = AgentSchema.parse(name);
  return {
    name: agent,
    reader: RUNNERS[agent],
    create: () => createFullAppAgent(agent, options),
  };
}

export function createFullAppAgent(
  agent: Agent,
  options: Pick<
    FullAppOptions,
    "browser" | "codexModel" | "claudeModel" | "preventCheating" | "recordBugs"
  >,
): EvalAgentDefinition {
  switch (agent) {
    case "mo":
      return moAgent;
    case "devin-qa":
      return devinQaAgent;
    case "browser-use":
      return browserUseAgent({
        preventCheating: options.preventCheating,
        recordBugs: options.recordBugs,
      });
    case "codex-playwright-mcp":
    case "codex-agent-browser":
    case "codex-e2e":
      return codexAgent(
        options.browser,
        agent === "codex-e2e"
          ? "e2e"
          : agent === "codex-agent-browser"
            ? "agent-browser"
            : "playwright-mcp",
        options.codexModel,
        options.preventCheating,
        options.recordBugs,
      );
    case "claude-playwright-mcp":
    case "claude-agent-browser":
    case "claude-e2e":
      return claudeAgent(
        options.browser,
        agent === "claude-e2e"
          ? "e2e"
          : agent === "claude-agent-browser"
            ? "agent-browser"
            : "playwright-mcp",
        options.claudeModel,
        options.preventCheating,
        options.recordBugs,
      );
  }
}
