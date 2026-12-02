import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { LabelSource } from "../fixtures/types";

const DatasetSchema = z.object({
  bugs: z.array(z.object({ name: z.string() }).passthrough()),
});

// A single reproSteps list and a one-case list of lists are the same label.
function asCases(bug: Record<string, unknown>) {
  const steps = bug.reproSteps;
  if (!Array.isArray(steps) || steps.some((step) => Array.isArray(step)))
    return bug;
  return { ...bug, reproSteps: [steps] };
}

export function labelFiles(labels: LabelSource, filename: string) {
  if ("directory" in labels) return [path.join(labels.directory, filename)];
  return labels.areas.map((area) => path.join(area, filename));
}

/** Reads a label file from a fixture's folder, or combines it across the fixture's areas. */
export async function readDataset(
  labels: LabelSource,
  filename: string,
): Promise<string> {
  const files = labelFiles(labels, filename);
  if ("directory" in labels) return readFile(files[0], "utf8");
  if (!files.length) throw new Error(`No area datasets found for ${filename}.`);
  const datasets = await Promise.all(
    files.map(async (areaFile) => {
      try {
        return DatasetSchema.parse(JSON.parse(await readFile(areaFile, "utf8")))
          .bugs;
      } catch (error) {
        throw new Error(`Cannot load area dataset ${areaFile}.`, {
          cause: error,
        });
      }
    }),
  );
  const combined = new Map<string, (typeof datasets)[number][number]>();
  // Store the case-list form so the merged text and its hash don't depend on which format each file uses.
  for (const bug of datasets.flat().map(asCases)) {
    const previous = combined.get(bug.name as string);
    if (previous && !isDeepStrictEqual(previous, bug)) {
      throw new Error(
        `Conflicting labels for ${bug.name} in ${files.join(", ")}.`,
      );
    }
    combined.set(bug.name as string, bug as (typeof datasets)[number][number]);
  }
  return JSON.stringify({ bugs: [...combined.values()] }) + "\n";
}
