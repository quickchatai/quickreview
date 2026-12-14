// The one registry of supported CI systems. `scan/facts.ts` (what the repo
// uses, for the portrait) and `lintconfig.ts` (which definitions a lint run
// is read from) both derive from it, so adding a provider is one edit.

export interface CiSystem {
  readonly system: string;
  /** A directory whose yaml/json files are definitions (lint discovery). */
  readonly dir?: string;
  /** A single root-level definition file. */
  readonly file?: string;
  /** Repo-relative path test for the facts side. */
  readonly matches: (path: string) => boolean;
}

export const CI_SYSTEMS: readonly CiSystem[] = [
  {
    system: "GitHub Actions",
    dir: ".github/workflows",
    matches: (f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f),
  },
  { system: "GitLab CI", file: ".gitlab-ci.yml", matches: (f) => f === ".gitlab-ci.yml" },
  { system: "CircleCI", dir: ".circleci", matches: (f) => f === ".circleci/config.yml" },
  { system: "Jenkins", file: "Jenkinsfile", matches: (f) => f === "Jenkinsfile" },
  {
    system: "Azure Pipelines",
    file: "azure-pipelines.yml",
    matches: (f) => f === "azure-pipelines.yml",
  },
  { system: "Travis CI", file: ".travis.yml", matches: (f) => f === ".travis.yml" },
  {
    system: "Bitbucket Pipelines",
    file: "bitbucket-pipelines.yml",
    matches: (f) => f === "bitbucket-pipelines.yml",
  },
  {
    system: "Buildkite",
    dir: ".buildkite",
    matches: (f) => /^\.buildkite\/[^/]+\.ya?ml$/.test(f),
  },
];

/** The CI system a repo-relative path is a definition of, or null. */
export function ciSystemOf(path: string): string | null {
  return CI_SYSTEMS.find((c) => c.matches(path))?.system ?? null;
}
