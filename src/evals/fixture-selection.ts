import path from "node:path";

import {
  DEFAULT_FIXTURE_ROOTS,
  FixtureRoots,
  exists,
  expandAppFixtureNames,
  fixtureLabels,
  loadAppDeployment,
  resolveAppFixture,
  selectBenchmarkFixtures,
  selectFixtureNames,
} from "../fixtures/catalog";
import { Fixture } from "../fixtures/types";
import { readGroundTruth } from "./ground-truth";

export async function selectComparisonFixtures(
  selection?: string,
  roots: FixtureRoots = DEFAULT_FIXTURE_ROOTS,
): Promise<Fixture[]> {
  const requestedNames = selection?.split(",").map((name) => name.trim()) ?? [];
  if (requestedNames.some((name) => !name)) {
    throw new Error("--fixtures requires comma-separated fixture names.");
  }
  let fixtures: Fixture[];
  if (requestedNames.length) {
    fixtures = await selectNamedAppFixtures(requestedNames, roots);
  } else {
    // Default evals include only apps with grading references; explicit names must validate them.
    fixtures = await selectBenchmarkFixtures({
      requestedNames,
      roots,
      filterFixture: async ({ name, directory }) => {
        const labels = await fixtureLabels(roots, name, directory);
        return (
          "areas" in labels ||
          exists(path.join(labels.directory, "ground-truth.json"))
        );
      },
    });
  }
  await Promise.all(fixtures.map(readGroundTruth));
  return fixtures;
}

async function selectNamedAppFixtures(
  requestedNames: string[],
  roots: FixtureRoots,
): Promise<Fixture[]> {
  const availableNames = await selectFixtureNames(roots, []);
  const names = [
    ...new Set(await expandAppFixtureNames(requestedNames, roots)),
  ];
  const unknownNames = names.filter(
    (name) => !name.includes("/") && !availableNames.includes(name),
  );
  if (unknownNames.length) {
    throw new Error(
      `Unknown fixture(s): ${unknownNames.join(", ")}. Available: ${availableNames.join(", ")}.`,
    );
  }
  const fixtures = await Promise.all(
    names.map(async (selection) => {
      const { name, directory } = await resolveAppFixture(selection, roots);
      return loadAppDeployment(name, directory, roots);
    }),
  );
  const seenNames = new Set<string>();
  return fixtures.filter(({ name }) => {
    if (seenNames.has(name)) return false;
    seenNames.add(name);
    return true;
  });
}
