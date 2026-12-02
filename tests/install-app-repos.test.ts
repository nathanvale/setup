import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  makeBunStubBin,
  makeInstallStubBin,
  makeSystemCommandBin,
  readStubCalls,
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import type { Profile } from "../src/install/rules.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(60_000);

const expectedGhMissingRepair =
  "install `gh` (run `brew bundle`), run `gh auth login`, then setup install";
const expectedGhSignedOutRepair = "run `gh auth login`, then setup install";
const expectedBunMissingRepair =
  "put `bun` on PATH (run `mise install`), then setup install";

type HyperflowState =
  | "absent"
  | "present"
  | "failed install"
  | "gh missing"
  | "signed out"
  | "bun missing";

type ExpectedRun = {
  readonly exitCode: number;
  readonly appRepos: readonly unknown[];
  readonly cloneCalls: number;
  readonly bunInstallCalls: number;
  readonly checkoutAfter: boolean;
};

const hyperflowStates: readonly HyperflowState[] = [
  "absent",
  "present",
  "failed install",
  "gh missing",
  "signed out",
  "bun missing",
];

const expectedSkipRepairs: Readonly<Partial<Record<HyperflowState, string>>> = {
  "gh missing": expectedGhMissingRepair,
  "signed out": expectedGhSignedOutRepair,
  "bun missing": expectedBunMissingRepair,
};

const profiles: readonly Profile[] = ["desktop", "server", "shell"];

function expectedRun(state: HyperflowState, profile: Profile): ExpectedRun {
  const checkoutBefore = state === "present";
  if (profile === "shell") {
    return {
      exitCode: 0,
      appRepos: [],
      cloneCalls: 0,
      bunInstallCalls: 0,
      checkoutAfter: checkoutBefore,
    };
  }
  const hyperflow = { name: "hyperflow", destination: "~/code/hyperflow" };
  if (state === "present") {
    return {
      exitCode: 0,
      appRepos: [{ ...hyperflow, status: "present", changed: false }],
      cloneCalls: 0,
      bunInstallCalls: 0,
      checkoutAfter: true,
    };
  }
  const skipRepair = expectedSkipRepairs[state];
  if (skipRepair !== undefined) {
    return {
      exitCode: 0,
      appRepos: [
        {
          ...hyperflow,
          status: "skipped",
          changed: false,
          repair: skipRepair,
        },
      ],
      cloneCalls: 0,
      bunInstallCalls: 0,
      checkoutAfter: false,
    };
  }
  if (state === "failed install") {
    return {
      exitCode: 3,
      appRepos: [],
      cloneCalls: 1,
      bunInstallCalls: 1,
      checkoutAfter: false,
    };
  }
  return {
    exitCode: 0,
    appRepos: [{ ...hyperflow, status: "cloned", changed: true }],
    cloneCalls: 1,
    bunInstallCalls: 1,
    checkoutAfter: true,
  };
}

function makeHyperflowHome(root: string, state: HyperflowState) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  seedPointerTargets(home);
  const { binDir, logFile } = makeInstallStubBin(root);
  const bunStub = makeBunStubBin(root, logFile);
  const stubDirs =
    state === "bun missing" ? binDir : `${bunStub.binDir}:${binDir}`;
  const systemCommands = makeSystemCommandBin(root);
  const env: Record<string, string> = {
    HOME: home,
    XDG_STATE_HOME: stateHome,
    PATH: `${stubDirs}:${systemCommands.binDir}`,
    STUB_GH_CLONE_FILE: "bin/hyperflow",
  };
  if (state !== "signed out") env.STUB_GH_AUTH_OK = "1";
  if (state === "failed install") env.STUB_BUN_INSTALL_FAIL = "1";
  if (state === "gh missing") rmSync(join(binDir, "gh"));
  if (state === "present") {
    seedAppRepoCommands(home);
    writeFileSync(join(home, "code", "hyperflow", "local-edit.txt"), "keep\n");
  }
  return { home, env, logFile };
}

function hyperflowCloneCalls(calls: readonly string[]): readonly string[] {
  return calls.filter((line) =>
    line.startsWith("gh repo clone nathanvale/hyperflow "),
  );
}

function bunInstallCalls(calls: readonly string[]): readonly string[] {
  return calls.filter((line) => line.startsWith("bun install"));
}

function cloneLeftovers(home: string): readonly string[] {
  const codeDir = join(home, "code");
  return readdirSync(codeDir).filter((entry) => entry.includes("setup-clone"));
}

function appReposOf(parsed: unknown): unknown {
  const result: unknown = Reflect.get(Object(parsed), "result");
  const data: unknown = Reflect.get(Object(result), "data");
  return Reflect.get(Object(data), "appRepos");
}

describe("HyperFlow app repository install", () => {
  for (const state of hyperflowStates) {
    for (const profile of profiles) {
      test(`install --profile ${profile} with HyperFlow ${state} leaves the checkout only when cloned and installed`, () => {
        const root = testFolder("install-app-repos-state-");
        try {
          const { home, env, logFile } = makeHyperflowHome(root, state);
          const expected = expectedRun(state, profile);
          const checkout = join(home, "code", "hyperflow");
          const before = existsSync(checkout)
            ? captureFingerprint(checkout)
            : null;

          const installed = runSetupCli(
            ["install", "--profile", profile, "--json"],
            env,
          );

          const calls = readStubCalls(logFile);
          expect({
            exitCode: installed.exitCode,
            stderr: installed.stderr,
            cloneCalls: hyperflowCloneCalls(calls).length,
            bunInstallCalls: bunInstallCalls(calls).length,
            checkoutAfter: existsSync(checkout),
            leftovers: cloneLeftovers(home),
          }).toEqual({
            exitCode: expected.exitCode,
            stderr: "",
            cloneCalls: expected.cloneCalls,
            bunInstallCalls: expected.bunInstallCalls,
            checkoutAfter: expected.checkoutAfter,
            leftovers: [],
          });
          if (expected.exitCode === 0) {
            expect(appReposOf(installed.parsed)).toEqual(expected.appRepos);
          }
          if (before !== null) {
            expect(
              compareFingerprints(before, captureFingerprint(checkout)).equal,
            ).toBe(true);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }

  test("desktop install clones into staging, runs bun install --frozen-lockfile there once, and a second run reports present and runs nothing", () => {
    const root = testFolder("install-app-repos-clone-");
    try {
      const { home, env, logFile } = makeHyperflowHome(root, "absent");

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const calls = readStubCalls(logFile);
      const clones = hyperflowCloneCalls(calls);
      const installs = bunInstallCalls(calls);
      expect({ clones: clones.length, installs: installs.length }).toEqual({
        clones: 1,
        installs: 1,
      });
      const stagingPrefix = `gh repo clone nathanvale/hyperflow ${join(home, "code")}/.hyperflow.setup-clone-`;
      expect(clones[0]?.startsWith(stagingPrefix)).toBe(true);
      const staging = clones[0]?.slice(
        "gh repo clone nathanvale/hyperflow ".length,
      );
      expect(installs[0]).toBe(
        `bun install --frozen-lockfile --cwd ${staging}`,
      );
      expect(
        calls.indexOf(clones[0] ?? "") < calls.indexOf(installs[0] ?? ""),
      ).toBe(true);
      expect(
        existsSync(join(home, "code", "hyperflow", "bin", "hyperflow")),
      ).toBe(true);
      expect(existsSync(join(home, "code", "hyperflow", "node_modules"))).toBe(
        true,
      );

      writeFileSync(logFile, "");
      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(appReposOf(second.parsed)).toEqual([
        {
          name: "hyperflow",
          destination: "~/code/hyperflow",
          status: "present",
          changed: false,
        },
      ]);
      const secondCalls = readStubCalls(logFile);
      expect(hyperflowCloneCalls(secondCalls)).toEqual([]);
      expect(bunInstallCalls(secondCalls)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the HyperFlow test PATH carries every command the install stubs run, so the mise stub files each agent CLI under its slug", () => {
    const root = testFolder("install-app-repos-stub-commands-");
    try {
      const { env } = makeHyperflowHome(root, "absent");

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );

      expect(installed.exitCode).toBe(0);
      expect(readdirSync(join(root, "fake-mise-installs")).toSorted()).toEqual([
        "aqua-anthropics-claude-code",
        "aqua-google-antigravity-antigravity-cli",
        "aqua-openai-codex",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed bun install reports the failure by name and leaves no ~/code/hyperflow or staging folder", () => {
    const root = testFolder("install-app-repos-failed-");
    try {
      const { home, env } = makeHyperflowHome(root, "failed install");

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        message:
          "Install step app-repos failed for desktop (hyperflow: bun install exit 1).",
        result: { causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL" },
      });
      expect(existsSync(join(home, "code", "hyperflow"))).toBe(false);
      expect(cloneLeftovers(home)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install output names the skip repair when gh is missing or signed out, or bun is missing", () => {
    for (const [state, repair] of [
      ["gh missing", expectedGhMissingRepair],
      ["signed out", expectedGhSignedOutRepair],
      ["bun missing", expectedBunMissingRepair],
    ] as const) {
      const root = testFolder("install-app-repos-skip-");
      try {
        const { env } = makeHyperflowHome(root, state);
        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(0);
        expect(installed.stdout).toContain(
          `Skipped ~/code/hyperflow: ${repair}.`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});

describe("HyperFlow app repository check", () => {
  test("check --profile desktop reports a missing ~/code/hyperflow/bin/hyperflow as drift and stops naming it once present", () => {
    const root = testFolder("check-app-repos-");
    try {
      const { home, env } = makeHyperflowHome(root, "absent");

      const missing = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(missing.exitCode).toBe(3);
      expect(missing.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_CHECK_DRIFT" },
      });
      expect(missing.stdout).toContain(
        "Missing app repository command(s): ~/code/hyperflow/bin/hyperflow.",
      );
      expect(appReposOf(missing.parsed)).toEqual([
        {
          name: "hyperflow",
          command: "~/code/hyperflow/bin/hyperflow",
          status: "missing",
        },
      ]);

      seedAppRepoCommands(home);
      const present = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(present.stdout).not.toContain("Missing app repository");
      expect(appReposOf(present.parsed)).toEqual([
        {
          name: "hyperflow",
          command: "~/code/hyperflow/bin/hyperflow",
          status: "in-place",
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("check --profile shell never names HyperFlow", () => {
    const root = testFolder("check-app-repos-shell-");
    try {
      const { env } = makeHyperflowHome(root, "absent");
      const checked = runSetupCli(
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(checked.stdout).not.toContain("hyperflow");
      expect(appReposOf(checked.parsed)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
