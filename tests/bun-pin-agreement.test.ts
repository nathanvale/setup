import { describe, expect, test } from "bun:test";
import {
  allPinSources,
  buildMustRefuseCases,
  type PinFiles,
  type PinSource,
  perturbSinglePin,
  readRepoPinFiles,
} from "./support/bun-pin-fixtures.ts";

const exactSemverPattern = /^\d+\.\d+\.\d+$/;

type ParseResult =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly reason: string };

type PinObservation = {
  readonly source: PinSource;
  readonly result: ParseResult;
};

type AgreementResult =
  | {
      readonly ok: true;
      readonly version: string;
      readonly observations: readonly PinObservation[];
    }
  | {
      readonly ok: false;
      readonly problems: readonly string[];
      readonly observations: readonly PinObservation[];
    };

function asObject(value: unknown): object | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : null;
}

function validateExactSemver(value: unknown, label: string): ParseResult {
  if (typeof value !== "string" || !exactSemverPattern.test(value)) {
    return {
      ok: false,
      reason: `${label}: expected exact X.Y.Z version, got ${JSON.stringify(value)}`,
    };
  }
  return { ok: true, version: value };
}

function parseMiseTomlBunPin(content: string, label: PinSource): ParseResult {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(content);
  } catch (error) {
    return {
      ok: false,
      reason: `${label}: invalid TOML (${String(error)})`,
    };
  }
  const rootObj = asObject(parsed);
  const toolsObj =
    rootObj === null ? null : asObject(Reflect.get(rootObj, "tools"));
  if (toolsObj === null) {
    return { ok: false, reason: `${label}: missing [tools] table` };
  }
  return validateExactSemver(Reflect.get(toolsObj, "bun"), label);
}

function parseVersionsTsvBunPin(content: string): ParseResult {
  const label: PinSource = "config/toolchain/versions.tsv";
  const bunVersions: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const columns = line.split("|");
    if (columns.length !== 5) {
      return {
        ok: false,
        reason: `${label}: expected 5 pipe-delimited columns, got ${columns.length} in ${JSON.stringify(line)}`,
      };
    }
    if (columns[0] === "bun") {
      bunVersions.push(columns[1] ?? "");
    }
  }
  if (bunVersions.length !== 1) {
    return {
      ok: false,
      reason: `${label}: expected exactly 1 bun row, found ${bunVersions.length}`,
    };
  }
  return validateExactSemver(bunVersions[0], label);
}

function parsePackageJsonObject(
  content: string,
  label: PinSource,
):
  | { readonly ok: true; readonly doc: object }
  | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return {
      ok: false,
      reason: `${label}: invalid JSON (${String(error)})`,
    };
  }
  const doc = asObject(parsed);
  if (doc === null) {
    return { ok: false, reason: `${label}: root JSON value must be an object` };
  }
  return { ok: true, doc };
}

function parseDevEnginesPackageManagerBunPin(content: string): ParseResult {
  const label: PinSource = "package.json#devEngines.packageManager.version";
  const parsed = parsePackageJsonObject(content, label);
  if (!parsed.ok) return parsed;
  const devEngines = asObject(Reflect.get(parsed.doc, "devEngines"));
  const packageManager =
    devEngines === null
      ? null
      : asObject(Reflect.get(devEngines, "packageManager"));
  if (packageManager === null) {
    return {
      ok: false,
      reason: `${label}: missing devEngines.packageManager object`,
    };
  }
  const name: unknown = Reflect.get(packageManager, "name");
  if (name !== "bun") {
    return {
      ok: false,
      reason: `${label}: expected name "bun", got ${JSON.stringify(name)}`,
    };
  }
  const onFail: unknown = Reflect.get(packageManager, "onFail");
  if (onFail !== "error") {
    return {
      ok: false,
      reason: `${label}: expected onFail "error", got ${JSON.stringify(onFail)}`,
    };
  }
  return validateExactSemver(Reflect.get(packageManager, "version"), label);
}

function parseTypesBunPin(content: string): ParseResult {
  const label: PinSource = "package.json#devDependencies.@types/bun";
  const parsed = parsePackageJsonObject(content, label);
  if (!parsed.ok) return parsed;
  const devDeps = asObject(Reflect.get(parsed.doc, "devDependencies"));
  if (devDeps === null) {
    return { ok: false, reason: `${label}: missing devDependencies object` };
  }
  return validateExactSemver(Reflect.get(devDeps, "@types/bun"), label);
}

type SetupBunStepMatch =
  | { readonly matched: true; readonly version: unknown }
  | { readonly matched: false };

function extractSetupBunVersionFromStep(stepValue: unknown): SetupBunStepMatch {
  const step = asObject(stepValue);
  if (step === null) return { matched: false };
  const uses: unknown = Reflect.get(step, "uses");
  if (typeof uses !== "string" || !uses.startsWith("oven-sh/setup-bun@")) {
    return { matched: false };
  }
  const withBlock = asObject(Reflect.get(step, "with"));
  return {
    matched: true,
    version:
      withBlock === null ? undefined : Reflect.get(withBlock, "bun-version"),
  };
}

function collectSetupBunVersions(jobsObj: object): readonly unknown[] {
  const versions: unknown[] = [];
  for (const jobValue of Object.values(jobsObj)) {
    const job = asObject(jobValue);
    const steps: unknown = job === null ? undefined : Reflect.get(job, "steps");
    if (!Array.isArray(steps)) continue;
    for (const stepValue of steps) {
      const extracted = extractSetupBunVersionFromStep(stepValue);
      if (extracted.matched) versions.push(extracted.version);
    }
  }
  return versions;
}

function parseCiWorkflowBunPin(content: string): ParseResult {
  const label: PinSource = ".github/workflows/ci.yml#bun-version";
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(content);
  } catch (error) {
    return {
      ok: false,
      reason: `${label}: invalid YAML (${String(error)})`,
    };
  }
  const rootObj = asObject(parsed);
  const jobsObj =
    rootObj === null ? null : asObject(Reflect.get(rootObj, "jobs"));
  if (jobsObj === null) {
    return { ok: false, reason: `${label}: missing jobs mapping` };
  }
  const versions = collectSetupBunVersions(jobsObj);
  if (versions.length !== 1) {
    return {
      ok: false,
      reason: `${label}: expected exactly 1 oven-sh/setup-bun step, found ${versions.length}`,
    };
  }
  return validateExactSemver(versions[0], label);
}

function checkBunPinAgreement(files: PinFiles): AgreementResult {
  const observations: readonly PinObservation[] = [
    {
      source: "config/mise/source.toml",
      result: parseMiseTomlBunPin(
        files.miseSourceToml,
        "config/mise/source.toml",
      ),
    },
    {
      source: "config/toolchain/versions.tsv",
      result: parseVersionsTsvBunPin(files.toolchainVersionsTsv),
    },
    {
      source: "mise.toml",
      result: parseMiseTomlBunPin(files.rootMiseToml, "mise.toml"),
    },
    {
      source: "package.json#devEngines.packageManager.version",
      result: parseDevEnginesPackageManagerBunPin(files.packageJson),
    },
    {
      source: "package.json#devDependencies.@types/bun",
      result: parseTypesBunPin(files.packageJson),
    },
    {
      source: ".github/workflows/ci.yml#bun-version",
      result: parseCiWorkflowBunPin(files.ciWorkflowYaml),
    },
  ];

  const problems: string[] = [];
  const validVersions = new Map<PinSource, string>();
  for (const observation of observations) {
    if (observation.result.ok) {
      validVersions.set(observation.source, observation.result.version);
    } else {
      problems.push(observation.result.reason);
    }
  }

  const distinctVersions = [...new Set(validVersions.values())];
  if (distinctVersions.length > 1) {
    const summary = [...validVersions.entries()]
      .map(([source, version]) => `${source}=${version}`)
      .join(", ");
    problems.push(`Declared Bun pins disagree: ${summary}`);
  }

  if (problems.length > 0 || distinctVersions.length !== 1) {
    return { ok: false, problems, observations };
  }

  const [agreedVersion] = distinctVersions;
  if (agreedVersion === undefined) {
    return {
      ok: false,
      problems: ["No Bun pin version resolved"],
      observations,
    };
  }

  return { ok: true, version: agreedVersion, observations };
}

describe("declared Bun pin agreement", () => {
  test("all six declared Bun pins in the repository agree on one exact version", () => {
    const result = checkBunPinAgreement(readRepoPinFiles());

    expect(result.ok ? [] : result.problems).toEqual([]);
    if (!result.ok) {
      throw new Error(result.problems.join("\n"));
    }
    expect(
      result.observations.map((observation) => observation.source),
    ).toEqual([...allPinSources]);
    expect(result.version).toMatch(exactSemverPattern);
    for (const observation of result.observations) {
      expect(observation.result).toEqual({
        ok: true,
        version: result.version,
      });
    }
  });

  test("drifting any single declared pin source to another version fails agreement and names that source", () => {
    const baseline = readRepoPinFiles();
    const agreed = checkBunPinAgreement(baseline);
    expect(agreed.ok ? [] : agreed.problems).toEqual([]);
    if (!agreed.ok) return;

    const driftedVersion = agreed.version === "1.4.4" ? "1.4.5" : "1.4.4";

    for (const source of allPinSources) {
      const perturbed = perturbSinglePin({
        files: baseline,
        source,
        fromVersion: agreed.version,
        toVersion: driftedVersion,
      });
      const result = checkBunPinAgreement(perturbed);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.problems.join("\n")).toContain(
        `${source}=${driftedVersion}`,
      );
    }
  });

  test("must-refuse inputs per syntax form (TOML, TSV, JSON, YAML) are rejected", () => {
    const baseline = readRepoPinFiles();
    for (const testCase of buildMustRefuseCases(baseline)) {
      const result = checkBunPinAgreement(testCase.mutated);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.problems.join("\n")).toContain(testCase.expectedFragment);
    }
  });
});
