import { Codex } from "@openai/codex-sdk";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { claudeRunner } from "../agents/claude/runner";
import { codexRunner } from "../agents/codex/runner";
import { devinQaRunner } from "../agents/devin/qa-reader";
import { moRunner } from "../agents/mo/runner";
import { AgentReportReader } from "../agents/report-reader";
import {
  KnownBug,
  KnownInvalidFinding,
  loadGroundTruth,
  loadKnownInvalid,
  readGroundTruth,
} from "../evals/ground-truth";
import { DurationSchema, Finding } from "../evals/reports";
import {
  Agent,
  ScoreSchema,
  metrics,
  reportDirectory,
  throughput,
  writeScores,
} from "../evals/scores";
import { Fixture } from "../fixtures/types";
import { partitionAreaAssessment } from "./area-assessment";
import { Assessment, dedupeAssessment, scoreAssessment } from "./assessment";
import {
  GRADING_JUDGE,
  GRADING_METHOD_SHA256,
  GRADING_OUTPUT_SCHEMA,
  GRADING_PROMPT_TEMPLATE,
  GRADING_RETRY_INSTRUCTION,
  GRADING_THREAD_OPTIONS,
  JudgeAssessmentError,
  JudgeOutputSchema,
  gradingPrompt,
  toAssessment,
} from "./contract";
import { GradingPromptRunner } from "./proxy";
import { OutsideAreaReview, writeReviewArtifacts } from "./review-artifacts";

const root = path.resolve(import.meta.dirname, "../..");
export const RUNNERS: Record<Agent, AgentReportReader> = {
  mo: moRunner,
  "devin-qa": devinQaRunner,
  // Browser Use saves report.json and cost.json in the Codex runner's format.
  "browser-use": {
    ...codexRunner,
    name: "browser-use",
    reportDirectory: "browser-use",
  },
  "codex-playwright-mcp": codexRunner,
  "claude-playwright-mcp": claudeRunner,
  "codex-agent-browser": {
    ...codexRunner,
    name: "codex-agent-browser",
    reportDirectory: "codex-agent-browser",
  },
  "claude-agent-browser": {
    ...claudeRunner,
    name: "claude-agent-browser",
    reportDirectory: "claude-agent-browser",
  },
  "codex-e2e": {
    ...codexRunner,
    name: "codex-e2e",
    reportDirectory: "codex-e2e",
  },
  "claude-e2e": {
    ...claudeRunner,
    name: "claude-e2e",
    reportDirectory: "claude-e2e",
  },
};

/** What grading reads from a fixture. */
export type GradedFixture = Pick<Fixture, "name" | "labels" | "fullAppLabels">;

export async function gradeFixture(
  fixture: GradedFixture,
  agent: string,
  codex: Codex,
  options: {
    reportsDirectory?: string;
    runId?: string;
    runner: AgentReportReader;
    signal?: AbortSignal;
    runPrompt?: GradingPromptRunner;
  },
) {
  options.signal?.throwIfAborted();
  const gradingMethod = options.runPrompt
    ? createHash("sha256")
        .update(`${GRADING_METHOD_SHA256}:openai-compatible-proxy`)
        .digest("hex")
    : GRADING_METHOD_SHA256;
  const { runner } = options;
  let directory: string;
  if (options.reportsDirectory) {
    directory = path.join(
      options.reportsDirectory,
      runner.reportDirectory,
      fixture.name,
    );
  } else {
    directory = reportDirectory(agent, fixture.name);
  }
  if (options.runId) directory = path.join(directory, options.runId);
  // A failed regrade must not leave an older score looking current.
  await rm(path.join(directory, "scores.csv"), { force: true });
  const { text: groundTruthFile, bugs: groundTruth } =
    await readGroundTruth(fixture);
  const knownInvalid = await loadKnownInvalid(fixture.labels);
  const report = await runner.getReport(directory);
  const flags = report.flags ?? [];
  const bugs = [...report.bugs, ...flags];
  const duration = DurationSchema.extend({
    partial: z.boolean().optional(),
  }).parse(
    JSON.parse(await readFile(path.join(directory, "duration.json"), "utf8")),
  );
  if ((duration.errors?.length ?? 0) > 0) {
    throw new Error(
      `Invalid report duration in ${directory}: execution errors were recorded.`,
    );
  }
  let judged = await judge(
    fixture,
    groundTruth,
    knownInvalid.bugs,
    bugs,
    codex,
    options.signal,
    options.runPrompt,
  );
  let outsideKnownHits = 0;
  let outsideKnownInvalid = 0;
  let outsideDuplicates = 0;
  let unverified = judged.unverified.length;
  let outsideGroundTruthHash = "";
  let outsideKnownInvalidHash = "";
  let outsideArea: OutsideAreaReview | undefined;
  if (fixture.fullAppLabels) {
    const fullGroundTruth = await loadGroundTruth(fixture.fullAppLabels);
    const fullKnownInvalid = await loadKnownInvalid(fixture.fullAppLabels);
    outsideGroundTruthHash = createHash("sha256")
      .update(fullGroundTruth.text)
      .digest("hex");
    outsideKnownInvalidHash = fullKnownInvalid.hash;
    const acceptedNames = new Set(groundTruth.map((bug) => bug.name));
    const rejectedNames = new Set(knownInvalid.bugs.map((bug) => bug.name));
    const remainingGroundTruth = fullGroundTruth.bugs.filter(
      (bug) => !acceptedNames.has(bug.name),
    );
    const remainingKnownInvalid = fullKnownInvalid.bugs.filter(
      (bug) => !rejectedNames.has(bug.name),
    );
    const findingIndices = judged.unverified.map(
      (finding) => finding.findingIndex,
    );
    const remaining = await judge(
      fixture,
      remainingGroundTruth,
      remainingKnownInvalid,
      findingIndices.map((index) => bugs[index]),
      codex,
      options.signal,
      options.runPrompt,
    );
    const partition = partitionAreaAssessment(
      judged,
      remaining,
      findingIndices,
    );
    judged = partition.assessment;
    outsideKnownHits = partition.outsideKnownHits;
    outsideKnownInvalid = partition.outsideKnownInvalid;
    outsideDuplicates = partition.outsideDuplicates.length;
    unverified = partition.unverified;
    outsideArea = {
      knownHits: remaining.matches.map((match) => ({
        findingIndex: findingIndices[match.findingIndex],
        reference: remainingGroundTruth[match.groundTruthIndex],
        reason: match.reason,
      })),
      knownInvalid: remaining.invalidMatches.map((match) => ({
        findingIndex: findingIndices[match.findingIndex],
        reference: remainingKnownInvalid[match.knownInvalidIndex],
        reason: match.reason,
      })),
      duplicates: partition.outsideDuplicates,
    };
    await writeFile(
      path.join(directory, "outside-area-grading.json"),
      JSON.stringify(
        {
          groundTruth: remainingGroundTruth,
          knownInvalid: remainingKnownInvalid,
          findingIndices,
          assessment: remaining,
          outsideDuplicates: partition.outsideDuplicates,
          groundTruthHash: outsideGroundTruthHash,
          knownInvalidHash: outsideKnownInvalidHash,
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    await rm(path.join(directory, "outside-area-grading.json"), {
      force: true,
    });
  }
  const {
    assessment,
    knownHits: matchedBugs,
    scores,
  } = scoreAssessment(judged, groundTruth);
  const knownHits = scores.known_hits;
  const knownInvalidCount = assessment.invalidMatches.length;
  const duplicates = assessment.duplicates.length;
  await writeFile(
    path.join(directory, "grading.json"),
    JSON.stringify(
      {
        judge: GRADING_JUDGE,
        grading_method_sha256: gradingMethod,
        gradingPromptTemplate: GRADING_PROMPT_TEMPLATE,
        groundTruth,
        knownHits: matchedBugs,
        bugs,
        flags,
        assessment,
        knownInvalid: knownInvalid.bugs,
        outsideArea,
      },
      null,
      2,
    ) + "\n",
  );
  const reviewPath = await writeReviewArtifacts({
    reportDirectory: directory,
    report: { ...report, bugs },
    assessment,
    groundTruth,
    knownInvalid: knownInvalid.bugs,
    outsideArea,
  });
  const score = ScoreSchema.parse({
    fixture: fixture.name,
    agent,
    ground_truth_sha256: createHash("sha256")
      .update(groundTruthFile)
      .digest("hex"),
    known_invalid_sha256: knownInvalid.hash,
    judge: GRADING_JUDGE,
    grading_method_sha256: gradingMethod,
    ground_truth: groundTruth.length,
    bugs: bugs.length,
    flags: flags.length,
    ...scores,
    unverified,
    outside_area_known_hits: outsideKnownHits,
    outside_area_known_invalid: outsideKnownInvalid,
    outside_area_duplicates: outsideDuplicates,
    outside_area_precision: metrics(outsideKnownHits, outsideKnownInvalid, 0)
      .precision,
    outside_area_ground_truth_sha256: outsideGroundTruthHash,
    outside_area_known_invalid_sha256: outsideKnownInvalidHash,
    duplicates,
    known_invalid: knownInvalidCount,
    ...metrics(
      knownHits,
      knownInvalidCount,
      groundTruth.length,
      scores.duplicate_known_hits,
      scores.duplicate_known_invalid,
      scores.extra_known_hits,
    ),
    ...throughput(bugs.length, knownHits, report.durationSeconds),
    review_path: options.runId
      ? path.posix.join(options.runId, reviewPath)
      : reviewPath,
    duration_seconds: report.durationSeconds,
    cost_usd: report.costUsd,
    cost_complete: report.costComplete,
    partial: duration.partial ?? false,
    time_limit_ms: duration.timeLimitMs ?? null,
  });
  await writeScores(path.join(directory, "scores.csv"), [score]);
  process.stdout.write(
    `${fixture.name}: ${agent} scores written to ${directory}/scores.csv\n`,
  );
  return score;
}
export async function judge(
  fixture: GradedFixture,
  groundTruth: KnownBug[],
  knownInvalid: KnownInvalidFinding[],
  bugs: Finding[],
  codex: Codex,
  signal?: AbortSignal,
  runPrompt?: GradingPromptRunner,
): Promise<Assessment> {
  signal?.throwIfAborted();
  if (bugs.length === 0) {
    return {
      matches: [],
      invalidMatches: [],
      duplicates: [],
      unverified: [],
      severities: [],
    };
  }
  type Grade = z.infer<typeof JudgeOutputSchema>["findings"][number];
  const grades = new Map<number, Grade>();
  let stalledAttempts = 0;
  let feedback = "";
  while (grades.size < bugs.length) {
    signal?.throwIfAborted();
    const remaining = bugs.flatMap((_, index) =>
      grades.has(index) ? [] : [index],
    );
    const prompt = gradingPrompt(
      fixture.name,
      groundTruth,
      knownInvalid,
      remaining.map((index) => bugs[index]),
      remaining,
    );
    const requestPrompt = feedback
      ? `${prompt}\n\n${GRADING_RETRY_INSTRUCTION}\n${feedback}`
      : prompt;
    let finalResponse: string;
    if (runPrompt) {
      finalResponse = await runPrompt(requestPrompt, signal);
    } else {
      const thread = codex.startThread({
        ...GRADING_THREAD_OPTIONS,
        workingDirectory: root,
      });
      const result = await thread.run(requestPrompt, {
        signal,
        outputSchema: GRADING_OUTPUT_SCHEMA,
      });
      finalResponse = result.finalResponse;
    }
    signal?.throwIfAborted();
    const previousCount = grades.size;
    const errors: string[] = [];
    try {
      const output = z
        .object({ findings: z.array(z.unknown()) })
        .strict()
        .parse(JSON.parse(finalResponse));
      const idSchema = z.object({
        findingIndex: z.number().int().nonnegative(),
      });
      const counts = new Map<number, number>();
      for (const item of output.findings) {
        const id = idSchema.safeParse(item);
        if (id.success)
          counts.set(
            id.data.findingIndex,
            (counts.get(id.data.findingIndex) ?? 0) + 1,
          );
      }
      for (const item of output.findings) {
        const parsed = JudgeOutputSchema.shape.findings.element.safeParse(item);
        if (!parsed.success) {
          errors.push(parsed.error.message);
          continue;
        }
        const grade = parsed.data;
        if (
          !remaining.includes(grade.findingIndex) ||
          counts.get(grade.findingIndex) !== 1
        ) {
          errors.push(
            `Unexpected or repeated findingIndex ${grade.findingIndex}. Return each requested findingIndex exactly once.`,
          );
          continue;
        }
        try {
          // Validate references independently so one bad grade cannot discard its valid peers.
          toAssessment(
            { findings: [{ ...grade, findingIndex: 0 }] },
            1,
            groundTruth,
            knownInvalid,
          );
          grades.set(grade.findingIndex, grade);
        } catch (err) {
          if (!(err instanceof JudgeAssessmentError)) throw err;
          errors.push(`Finding index ${grade.findingIndex}: ${err.message}`);
        }
      }
    } catch (err) {
      signal?.throwIfAborted();
      if (!(err instanceof SyntaxError || err instanceof z.ZodError)) throw err;
      errors.push("Return valid JSON that matches the output schema.");
    }
    if (grades.size === bugs.length) break;
    const unresolved = remaining.filter((index) => !grades.has(index));
    feedback = [
      `Unresolved findingIndex values: ${unresolved.join(", ")}.`,
      ...errors,
    ].join("\n");
    stalledAttempts = grades.size === previousCount ? stalledAttempts + 1 : 0;
    if (stalledAttempts >= 2) {
      throw new JudgeAssessmentError(
        `Judge made no progress twice. ${feedback}`,
      );
    }
  }
  return dedupeAssessment(
    toAssessment(
      {
        findings: [...grades.values()].sort(
          (a, b) => a.findingIndex - b.findingIndex,
        ),
      },
      bugs.length,
      groundTruth,
      knownInvalid,
    ),
  );
}
