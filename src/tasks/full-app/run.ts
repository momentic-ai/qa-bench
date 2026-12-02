import { selectComparisonFixtures } from "../../evals/fixture-selection";
import { createRunId } from "../../evals/report-files";
import { ExtraAgents, selectFullAppAgent } from "./agent";
import { FullAppGrader } from "./grader";
import { FullAppOptions } from "./options";
import { runFullAppFixtures } from "./run-fixtures";

export async function runFullAppEval(
  options: FullAppOptions,
  extraAgents: ExtraAgents = {},
): Promise<void> {
  const agent = selectFullAppAgent(options, extraAgents);
  const fixtures = await selectComparisonFixtures(
    options.fixtures,
    options.fixtureRoots,
  );
  const runId = createRunId();
  const grader = new FullAppGrader(
    agent.name,
    fixtures,
    options.outputDirectory,
    runId,
    agent.reader,
  );
  try {
    await runFullAppFixtures({
      agent: await agent.create(),
      options,
      runId,
      fixtures,
      onComplete: (fixture, signal) => grader.grade(fixture, runId, signal),
    });
  } finally {
    await grader.save();
  }
}
