import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");

export const allPinSources = [
  "config/mise/source.toml",
  "config/toolchain/versions.tsv",
  "mise.toml",
  "package.json#devEngines.packageManager.version",
  "package.json#devDependencies.@types/bun",
  ".github/workflows/ci.yml#bun-version",
] as const;

export type PinSource = (typeof allPinSources)[number];

export type PinFiles = {
  readonly miseSourceToml: string;
  readonly toolchainVersionsTsv: string;
  readonly rootMiseToml: string;
  readonly packageJson: string;
  readonly ciWorkflowYaml: string;
};

type MustRefuseCase = {
  readonly name: string;
  readonly mutated: PinFiles;
  readonly expectedFragment: string;
};

function asObject(value: unknown): object | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : null;
}

function packageJsonFixture(options: {
  readonly devEngines?: unknown;
  readonly typesBun?: string;
}): string {
  const devEngines =
    "devEngines" in options
      ? options.devEngines
      : {
          packageManager: { name: "bun", version: "1.4.5", onFail: "error" },
        };
  return JSON.stringify({
    ...(devEngines === undefined ? {} : { devEngines }),
    devDependencies: { "@types/bun": options.typesBun ?? "1.4.5" },
  });
}

function replaceDevEnginesPackageManagerVersion(
  content: string,
  toVersion: string,
): string {
  const doc = asObject(JSON.parse(content));
  const devEngines =
    doc === null ? null : asObject(Reflect.get(doc, "devEngines"));
  const packageManager =
    devEngines === null
      ? null
      : asObject(Reflect.get(devEngines, "packageManager"));
  if (doc === null || devEngines === null || packageManager === null) {
    throw new Error("Expected package.json with devEngines.packageManager");
  }
  return JSON.stringify({
    ...doc,
    devEngines: {
      ...devEngines,
      packageManager: { ...packageManager, version: toVersion },
    },
  });
}

export function readRepoPinFiles(): PinFiles {
  return {
    miseSourceToml: readFileSync(
      join(repoRoot, "config", "mise", "source.toml"),
      "utf8",
    ),
    toolchainVersionsTsv: readFileSync(
      join(repoRoot, "config", "toolchain", "versions.tsv"),
      "utf8",
    ),
    rootMiseToml: readFileSync(join(repoRoot, "mise.toml"), "utf8"),
    packageJson: readFileSync(join(repoRoot, "package.json"), "utf8"),
    ciWorkflowYaml: readFileSync(
      join(repoRoot, ".github", "workflows", "ci.yml"),
      "utf8",
    ),
  };
}

export function perturbSinglePin(options: {
  readonly files: PinFiles;
  readonly source: PinSource;
  readonly fromVersion: string;
  readonly toVersion: string;
}): PinFiles {
  const { files, source, fromVersion, toVersion } = options;
  switch (source) {
    case "config/mise/source.toml":
      return {
        ...files,
        miseSourceToml: files.miseSourceToml.replace(
          `bun = "${fromVersion}"`,
          `bun = "${toVersion}"`,
        ),
      };
    case "config/toolchain/versions.tsv":
      return {
        ...files,
        toolchainVersionsTsv: files.toolchainVersionsTsv.replace(
          `bun|${fromVersion}|`,
          `bun|${toVersion}|`,
        ),
      };
    case "mise.toml":
      return {
        ...files,
        rootMiseToml: files.rootMiseToml.replace(
          `bun = "${fromVersion}"`,
          `bun = "${toVersion}"`,
        ),
      };
    case "package.json#devEngines.packageManager.version":
      return {
        ...files,
        packageJson: replaceDevEnginesPackageManagerVersion(
          files.packageJson,
          toVersion,
        ),
      };
    case "package.json#devDependencies.@types/bun":
      return {
        ...files,
        packageJson: files.packageJson.replace(
          `"@types/bun": "${fromVersion}"`,
          `"@types/bun": "${toVersion}"`,
        ),
      };
    case ".github/workflows/ci.yml#bun-version":
      return {
        ...files,
        ciWorkflowYaml: files.ciWorkflowYaml.replace(
          `bun-version: ${fromVersion}`,
          `bun-version: ${toVersion}`,
        ),
      };
    default: {
      const unhandled: never = source;
      throw new Error(`Unhandled pin source: ${String(unhandled)}`);
    }
  }
}

export function buildMustRefuseCases(
  baseline: PinFiles,
): readonly MustRefuseCase[] {
  return [
    {
      name: "malformed TOML",
      mutated: { ...baseline, rootMiseToml: '[tools]\nbun = "1.4.5\n' },
      expectedFragment: "mise.toml: invalid TOML",
    },
    {
      name: "TOML missing bun pin",
      mutated: { ...baseline, miseSourceToml: '[tools]\nnode = "26.9.0"\n' },
      expectedFragment: "config/mise/source.toml: expected exact X.Y.Z",
    },
    {
      name: "TSV malformed column count",
      mutated: { ...baseline, toolchainVersionsTsv: "bun|1.4.5|mise\n" },
      expectedFragment:
        "config/toolchain/versions.tsv: expected 5 pipe-delimited columns",
    },
    {
      name: "malformed JSON",
      mutated: { ...baseline, packageJson: "{" },
      expectedFragment:
        "package.json#devEngines.packageManager.version: invalid JSON",
    },
    {
      name: "JSON missing devEngines.packageManager",
      mutated: {
        ...baseline,
        packageJson: packageJsonFixture({ devEngines: undefined }),
      },
      expectedFragment:
        "package.json#devEngines.packageManager.version: missing devEngines.packageManager object",
    },
    {
      name: "JSON non-bun devEngines.packageManager.name",
      mutated: {
        ...baseline,
        packageJson: packageJsonFixture({
          devEngines: {
            packageManager: { name: "pnpm", version: "1.4.5", onFail: "error" },
          },
        }),
      },
      expectedFragment:
        'package.json#devEngines.packageManager.version: expected name "bun"',
    },
    {
      name: "JSON non-error devEngines.packageManager.onFail",
      mutated: {
        ...baseline,
        packageJson: packageJsonFixture({
          devEngines: {
            packageManager: { name: "bun", version: "1.4.5", onFail: "warn" },
          },
        }),
      },
      expectedFragment:
        'package.json#devEngines.packageManager.version: expected onFail "error"',
    },
    {
      name: "JSON range devEngines.packageManager.version",
      mutated: {
        ...baseline,
        packageJson: packageJsonFixture({
          devEngines: {
            packageManager: { name: "bun", version: "^1.4.5", onFail: "error" },
          },
        }),
      },
      expectedFragment:
        "package.json#devEngines.packageManager.version: expected exact X.Y.Z",
    },
    {
      name: "JSON range @types/bun",
      mutated: {
        ...baseline,
        packageJson: packageJsonFixture({ typesBun: "^1.4.5" }),
      },
      expectedFragment:
        "package.json#devDependencies.@types/bun: expected exact X.Y.Z",
    },
    {
      name: "malformed YAML",
      mutated: { ...baseline, ciWorkflowYaml: "jobs:\n  check: [unclosed\n" },
      expectedFragment: ".github/workflows/ci.yml#bun-version: invalid YAML",
    },
    {
      name: "YAML missing setup-bun step",
      mutated: {
        ...baseline,
        ciWorkflowYaml:
          "jobs:\n  check:\n    steps:\n      - uses: actions/checkout@v4\n",
      },
      expectedFragment:
        ".github/workflows/ci.yml#bun-version: expected exactly 1 oven-sh/setup-bun step",
    },
  ];
}
