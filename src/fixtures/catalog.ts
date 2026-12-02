import { execFile } from "node:child_process";
import { access, lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import { DeploymentLayer, resolveDeployment } from "./deployment";
import {
  Fixture,
  FixtureRecipeSchema,
  FixtureSchema,
  LabelSource,
} from "./types";

const runCommand = promisify(execFile);

const packageDirectory = path.resolve(import.meta.dirname, "../..");
export const OSS_FIXTURES_DIRECTORY = path.join(
  packageDirectory,
  "fixtures",
  "web",
  "oss",
);

/** Fixture directories laid out like fixtures/web/oss. Each app recipe and area belongs to one of them. */
export type FixtureRoots = readonly string[];
export const DEFAULT_FIXTURE_ROOTS: FixtureRoots = [OSS_FIXTURES_DIRECTORY];

/** Resolves `<app>`, `oss/<app>` (full-app) and `[oss/]<app>/areas/<area>` to a fixture directory. */
export async function resolveAppFixture(
  selection: string,
  roots: FixtureRoots = DEFAULT_FIXTURE_ROOTS,
) {
  const parts = selection.split("/");
  if (parts[0] !== "oss") parts.unshift("oss");
  const [namespace, basename, variant, area] = parts;
  const invalidMessage = `Invalid fixture: ${selection}. Use <app>, oss/<app> or oss/<app>/areas/<area>.`;
  if (parts.length > 4 || namespace !== "oss" || !basename) {
    throw new Error(invalidMessage);
  }
  // A trailing slash (`gitea/`) is a full-app selection with an empty variant.
  const invalidVariant =
    variant === "areas" ? !area : Boolean(variant) || Boolean(area);
  if (invalidVariant) {
    throw new Error(invalidMessage);
  }
  await selectFixtureNames(roots, [basename]);
  if (variant === "areas") {
    const available = await productAreaNames(basename, roots);
    if (!available.includes(area)) {
      throw new Error(
        `Unknown product area: ${selection}. Available: ${available.join(", ")}.`,
      );
    }
    return {
      name: `${basename}/areas/${area}`,
      directory: await recipeDirectory(roots, basename, "areas", area),
    };
  }
  return {
    name: basename,
    directory: await recipeDirectory(roots, basename),
  };
}

export async function selectAppFixtures(
  requestedNames: string[] = [],
  roots: FixtureRoots = DEFAULT_FIXTURE_ROOTS,
) {
  let names = await expandAppFixtureNames(requestedNames, roots);
  if (!names.length) names = await selectFixtureNames(roots, []);
  const fixtures = await Promise.all(
    [...new Set(names)].map((name) => resolveAppFixture(name, roots)),
  );
  const seenNames = new Set<string>();
  return fixtures.filter(({ name }) => {
    if (seenNames.has(name)) return false;
    seenNames.add(name);
    return true;
  });
}

export async function listAppFixtureNames(
  roots: FixtureRoots = DEFAULT_FIXTURE_ROOTS,
) {
  return expandAppFixtureNames(["oss"], roots);
}

export async function expandAppFixtureNames(
  requestedNames: string[],
  roots: FixtureRoots = DEFAULT_FIXTURE_ROOTS,
) {
  const selections = await Promise.all(
    requestedNames.map(async (name) => {
      if (name === "oss-areas") {
        const apps = await selectFixtureNames(roots, []);
        return (
          await Promise.all(
            apps.map(async (app) =>
              (await productAreaNames(app, roots)).map(
                (area) => `oss/${app}/areas/${area}`,
              ),
            ),
          )
        ).flat();
      }
      const areaSelection = /^(?:oss\/)?([\w-]+)\/areas$/.exec(name);
      if (areaSelection) {
        await selectFixtureNames(roots, [areaSelection[1]]);
        return (await productAreaNames(areaSelection[1], roots)).map(
          (area) => `oss/${areaSelection[1]}/areas/${area}`,
        );
      }
      return name === "oss" ? selectFixtureNames(roots, []) : [name];
    }),
  );
  return selections.flat();
}

async function productAreaNames(app: string, roots: FixtureRoots) {
  const names = await listDirectories(
    roots.map((root) => path.join(root, app, "areas")),
  ).catch((error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  });
  return names.filter((name) => name !== "other");
}

/** An app with areas combines their labels across roots; an area or an app without areas uses its own folder. */
export async function fixtureLabels(
  roots: FixtureRoots,
  name: string,
  directory: string,
): Promise<LabelSource> {
  if (name.includes("/")) return { directory };
  return (await areaLabels(roots, name)) ?? { directory };
}

async function areaLabels(roots: FixtureRoots, app: string) {
  const areas = new Map<string, string>();
  let found = false;
  for (const root of roots) {
    const directory = path.join(root, app, "areas");
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (!entries) continue;
    found = true;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (areas.has(entry.name))
        throw new Error(
          `Area ${entry.name} of ${app} is in more than one fixture directory.`,
        );
      areas.set(entry.name, path.join(directory, entry.name));
    }
  }
  if (!found) return undefined;
  // Sorting by "<area>/" keeps the order of single-root paths, so label hashes stay stable.
  const sorted = [...areas].sort(([left], [right]) =>
    `${left}/` < `${right}/` ? -1 : 1,
  );
  return { areas: sorted.map(([, directory]) => directory) };
}

async function recipeDirectory(roots: FixtureRoots, ...segments: string[]) {
  const directories: string[] = [];
  for (const root of roots) {
    const directory = path.join(root, ...segments);
    if (await exists(path.join(directory, "fixture.json")))
      directories.push(directory);
  }
  if (directories.length !== 1) {
    throw new Error(
      `${segments.join("/")} needs fixture.json in exactly one fixture directory; found ${directories.length} in ${roots.join(", ")}.`,
    );
  }
  return directories[0];
}

export async function selectBenchmarkFixtures({
  requestedNames = [],
  filterFixture,
  roots = DEFAULT_FIXTURE_ROOTS,
}: {
  requestedNames?: string[];
  filterFixture?: (selection: {
    name: string;
    directory: string;
  }) => Promise<boolean>;
  roots?: FixtureRoots;
} = {}): Promise<Fixture[]> {
  const selected = await selectAppFixtures(requestedNames, roots);
  const fixtures = await Promise.all(
    selected.map(async ({ name, directory }): Promise<Fixture | null> => {
      if (filterFixture && !(await filterFixture({ name, directory }))) {
        // Caller-supplied selection policy can omit recipes before they are loaded.
        return null;
      }
      return loadAppDeployment(name, directory, roots);
    }),
  );
  return fixtures.filter((fixture) => fixture !== null);
}

async function readRecipe(
  directory: string,
  ancestors: string[] = [],
): Promise<{
  manifest: z.infer<typeof FixtureSchema>;
  layers: DeploymentLayer[];
}> {
  directory = path.resolve(directory);
  if (ancestors.includes(directory))
    throw new Error(`Cyclic fixture inheritance: ${directory}`);
  const { extends: parent, ...recipe } = FixtureRecipeSchema.parse(
    JSON.parse(await readFile(path.join(directory, "fixture.json"), "utf8")),
  );
  const layers: DeploymentLayer[] = [];
  let inherited: z.infer<typeof FixtureRecipeSchema> = {};
  if (parent) {
    const base = await readRecipe(path.resolve(directory, parent), [
      ...ancestors,
      directory,
    ]);
    inherited = base.manifest;
    layers.push(...base.layers);
  }
  layers.push({ directory, files: await discoverDeploymentFiles(directory) });
  return {
    manifest: FixtureSchema.parse({
      ...inherited,
      ...recipe,
      runtimeEnvironment: {
        ...inherited.runtimeEnvironment,
        ...recipe.runtimeEnvironment,
      },
    }),
    layers,
  };
}

export async function loadAppDeployment(
  name: string,
  directory: string,
  roots: FixtureRoots = DEFAULT_FIXTURE_ROOTS,
): Promise<Fixture> {
  directory = path.resolve(directory);
  const { manifest, layers } = await readRecipe(directory);
  const [app, , area] = name.split("/");
  return {
    ...manifest,
    type: "full-app",
    name,
    directory,
    labels: await fixtureLabels(roots, name, directory),
    fullAppLabels: area ? await areaLabels(roots, app) : undefined,
    deployment: resolveDeployment(layers),
  };
}

export async function selectFixtureNames(
  roots: FixtureRoots,
  requestedNames: string[],
) {
  const availableNames = await listDirectories(roots);
  const unknownNames = requestedNames.filter(
    (name) => !availableNames.includes(name),
  );
  if (unknownNames.length > 0) {
    throw new Error(
      `Unknown fixture(s): ${unknownNames.join(", ")}. Available: ${availableNames.join(", ")}.`,
    );
  }
  if (requestedNames.length) return [...new Set(requestedNames)];
  return availableNames;
}

/** Sorted subdirectory names across directories; missing ones count as empty unless all are. */
async function listDirectories(directories: readonly string[]) {
  const names = new Set<string>();
  let found = false;
  for (const directory of directories) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (!entries) continue;
    found = true;
    for (const entry of entries) if (entry.isDirectory()) names.add(entry.name);
  }
  if (!found) {
    throw Object.assign(
      new Error(`No fixture directory in ${directories.join(", ")}.`),
      { code: "ENOENT" },
    );
  }
  return [...names].sort();
}

export async function exists(file: string) {
  return access(file).then(
    () => true,
    () => false,
  );
}

export async function discoverDeploymentFiles(directory: string) {
  const { stdout } = await runCommand(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."],
    { cwd: directory },
  );
  const files = [...new Set(stdout.split("\0").filter(Boolean))]
    .filter((file) => {
      const name = path.posix.basename(file);
      return (
        name !== "ground-truth.json" &&
        name !== "known-invalid.json" &&
        name !== "candidate-findings.json" &&
        name !== "case.json" &&
        !name.endsWith("cases.ts") &&
        !["source", "runs", "reports", "areas"].includes(file.split("/")[0])
      );
    })
    .sort();
  const existingFiles: string[] = [];
  for (const file of files) {
    const entry = await lstat(path.join(directory, file)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          // Git still lists tracked recipes removed by an uncommitted edit.
          return null;
        }
        throw error;
      },
    );
    if (!entry) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) {
      // Recipes upload real files only; linked assets could escape the fixture directory.
      throw new Error(`Unsupported fixture recipe entry: ${file}`);
    }
    existingFiles.push(file);
  }
  return existingFiles;
}

export function selectRuntimeScript(
  files: { target: string }[],
  script: string,
) {
  return (
    files.find((file) => file.target === `case/${script}`) ??
    files.find((file) => file.target === `app/${script}`)
  )?.target;
}
