import { ExtraAgents } from "./agent";
import { gradeFullAppEval } from "./grade";
import { FullAppDefaults, parseFullAppOptions } from "./options";
import { runFullAppEval } from "./run";

export type FullAppCliOptions = FullAppDefaults & { agents?: ExtraAgents };

/** Runs, or with --grade-only regrades, a full-app eval from command-line arguments. */
export async function runFullAppCli(
  args: string[],
  { agents = {}, ...defaults }: FullAppCliOptions = {},
): Promise<void> {
  const options = parseFullAppOptions(args, defaults, Object.keys(agents));
  if (options.gradeOnly) {
    await gradeFullAppEval(options, agents);
  } else {
    await runFullAppEval(options, agents);
  }
}
