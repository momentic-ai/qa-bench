import { createHash } from "node:crypto";
import { z } from "zod";

import { Fixture, LabelSource } from "../fixtures/types";
import { labelFiles, readDataset } from "./dataset";
import { FindingSchema } from "./reports";

export const SeveritySchema = z.union([
  z.literal(1),
  z.literal(3),
  z.literal(5),
]);
// Labels list reproduction cases; a single list is read as one case.
export const ReproCasesSchema = z
  .union([z.array(z.array(z.string())), z.array(z.string())])
  .transform((steps) =>
    steps.length > 0 && steps.every((step) => Array.isArray(step))
      ? (steps as string[][])
      : [steps as string[]],
  );
/** Optional reviewer notes that tell a bug apart from similar ones. The judge reads them with the label. */
export const MatchingNotesSchema = z.object({
  prerequisites: z.array(z.string()).optional(),
  match: z.string().optional(),
  exclusions: z.array(z.string()).nullable().optional(),
  interactions: z
    .union([z.string(), z.array(z.string())])
    .nullable()
    .optional(),
  matchingGuidance: z.record(z.string(), z.unknown()).optional(),
});
export const KnownBugSchema = FindingSchema.extend({
  reproSteps: ReproCasesSchema,
  severity: SeveritySchema,
  ...MatchingNotesSchema.shape,
}).strict();
export type KnownBug = z.infer<typeof KnownBugSchema>;

export const KnownInvalidFindingSchema = FindingSchema.extend({
  reproSteps: ReproCasesSchema,
  reason: z.string().min(1),
  ...MatchingNotesSchema.shape,
}).strict();
export type KnownInvalidFinding = z.infer<typeof KnownInvalidFindingSchema>;

export const GroundTruthSchema = z
  .object({ bugs: z.array(KnownBugSchema) })
  .strict();

export const KnownInvalidSchema = z
  .object({ bugs: z.array(KnownInvalidFindingSchema) })
  .strict();

// Runs drop label fields they don't use, which other fixture roots may add;
// validate-labels keeps the strict schemas for fixtures/web/oss.
const LoadedGroundTruthSchema = z.object({
  bugs: z.array(z.object(KnownBugSchema.shape)),
});
const LoadedKnownInvalidSchema = z.object({
  bugs: z.array(z.object(KnownInvalidFindingSchema.shape)),
});

export async function loadGroundTruth(labels: LabelSource) {
  const text = await readDataset(labels, "ground-truth.json");
  const file = labelFiles(labels, "ground-truth.json").join(", ");
  const parsed = LoadedGroundTruthSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const severities = parsed.error.issues.filter(
      (issue) => issue.path[0] === "bugs" && issue.path[2] === "severity",
    );
    for (const issue of severities) {
      process.stderr.write(
        `${file}: bugs[${String(issue.path[1])}].severity is missing or invalid; required severity: 1 | 3 | 5.\n`,
      );
    }
    throw new Error(
      `Cannot load ground truth ${file}: ${parsed.error.message}`,
    );
  }
  return { text, bugs: parsed.data.bugs };
}
export async function loadKnownInvalid(labels: LabelSource) {
  let contents: string;
  try {
    contents = await readDataset(labels, "known-invalid.json");
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      throw err;
    }
    contents = '{"bugs":[]}\n';
  }
  const { bugs } = LoadedKnownInvalidSchema.parse(JSON.parse(contents));
  return { bugs, hash: createHash("sha256").update(contents).digest("hex") };
}

export function readGroundTruth(fixture: Pick<Fixture, "labels">) {
  return loadGroundTruth(fixture.labels);
}
