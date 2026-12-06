import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  makeOwnedKeyFixtureEnv,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const overrideRepair = "Remove or rename the override file";

function installCleanShellHome(root: string) {
  const fixture = makeOwnedKeyFixtureEnv(root);
  const installed = runSetupCli(
    ["install", "--profile", "shell", "--json"],
    fixture.env,
  );
  expect({
    exitCode: installed.exitCode,
    stderr: installed.stderr,
  }).toEqual({ exitCode: 0, stderr: "" });
  return fixture;
}

describe("setup check instruction override detection (AC-9)", () => {
  test("control: reports clean when neither Codex nor Pi has AGENTS.override.md", () => {
    const root = testFolder("setup-74-ac9-clean-");
    try {
      const { home, stateHome, env } = installCleanShellHome(root);

      const checked = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            ok: true,
            instructionOverrides: [
              {
                harness: "codex",
                path: "~/.codex/AGENTS.override.md",
                status: "absent",
              },
              {
                harness: "pi",
                path: "~/.pi/agent/AGENTS.override.md",
                status: "absent",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports ~/.codex/AGENTS.override.md when present with its cause code and repair", () => {
    const root = testFolder("setup-74-ac9-codex-");
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      writeFileSync(
        join(home, ".codex", "AGENTS.override.md"),
        "# local override\n",
      );

      const checked = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE",
          repairAction: overrideRepair,
          data: {
            ok: false,
            instructionOverrides: [
              {
                harness: "codex",
                path: "~/.codex/AGENTS.override.md",
                status: "present",
              },
              {
                harness: "pi",
                path: "~/.pi/agent/AGENTS.override.md",
                status: "absent",
              },
            ],
          },
        },
      });
      const message = String(Reflect.get(Object(checked.parsed), "message"));
      expect(message).toContain("~/.codex/AGENTS.override.md");
      expect(message).toContain(overrideRepair);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("honours CODEX_HOME for Codex override detection and ignores ~/.codex/AGENTS.override.md when CODEX_HOME points elsewhere", () => {
    const root = testFolder("setup-74-ac9-codex-home-");
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      const customCodexHome = join(root, "custom-codex");
      mkdirSync(customCodexHome, { recursive: true });
      writeFileSync(
        join(home, ".codex", "AGENTS.override.md"),
        "# default codex override ignored when CODEX_HOME is set\n",
      );

      const customEnv = { ...env, CODEX_HOME: customCodexHome };
      const cleanWithCustomHome = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        customEnv,
      );
      expect(cleanWithCustomHome.exitCode).toBe(0);
      expect(cleanWithCustomHome.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            ok: true,
            instructionOverrides: [
              {
                harness: "codex",
                path: join(customCodexHome, "AGENTS.override.md"),
                status: "absent",
              },
              {
                harness: "pi",
                path: "~/.pi/agent/AGENTS.override.md",
                status: "absent",
              },
            ],
          },
        },
      });

      const customOverridePath = join(customCodexHome, "AGENTS.override.md");
      writeFileSync(customOverridePath, "# custom codex home override\n");

      const driftedWithCustomHome = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        customEnv,
      );
      expect(driftedWithCustomHome.exitCode).toBe(3);
      expect(driftedWithCustomHome.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE",
          repairAction: overrideRepair,
          data: {
            ok: false,
            instructionOverrides: [
              {
                harness: "codex",
                path: customOverridePath,
                status: "present",
              },
              {
                harness: "pi",
                path: "~/.pi/agent/AGENTS.override.md",
                status: "absent",
              },
            ],
          },
        },
      });
      const message = String(
        Reflect.get(Object(driftedWithCustomHome.parsed), "message"),
      );
      expect(message).toContain(customOverridePath);
      expect(message).toContain(overrideRepair);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports ~/.pi/agent/AGENTS.override.md when present with its cause code and repair", () => {
    const root = testFolder("setup-74-ac9-pi-");
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      writeFileSync(
        join(home, ".pi", "agent", "AGENTS.override.md"),
        "# pi override\n",
      );

      const checked = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE",
          repairAction: overrideRepair,
          data: {
            ok: false,
            instructionOverrides: [
              {
                harness: "codex",
                path: "~/.codex/AGENTS.override.md",
                status: "absent",
              },
              {
                harness: "pi",
                path: "~/.pi/agent/AGENTS.override.md",
                status: "present",
              },
            ],
          },
        },
      });
      const message = String(Reflect.get(Object(checked.parsed), "message"));
      expect(message).toContain("~/.pi/agent/AGENTS.override.md");
      expect(message).toContain(overrideRepair);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports unreadable when CODEX_HOME cannot be traversed to inspect AGENTS.override.md", () => {
    const root = testFolder("setup-74-ac9-unreadable-");
    const customCodexHome = join(root, "locked-codex");
    let locked = false;
    try {
      const { home, stateHome, env } = installCleanShellHome(root);
      mkdirSync(customCodexHome, { recursive: true });
      chmodSync(customCodexHome, 0o000);
      locked = true;

      const checked = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        { ...env, CODEX_HOME: customCodexHome },
      );
      const expectedPath = join(customCodexHome, "AGENTS.override.md");
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE",
          repairAction: overrideRepair,
          data: {
            ok: false,
            instructionOverrides: [
              {
                harness: "codex",
                path: expectedPath,
                status: "unreadable",
              },
              {
                harness: "pi",
                path: "~/.pi/agent/AGENTS.override.md",
                status: "absent",
              },
            ],
          },
        },
      });
      const message = String(Reflect.get(Object(checked.parsed), "message"));
      expect(message).toContain(expectedPath);
      expect(message).toContain("unreadable");
      expect(message).toContain(overrideRepair);
    } finally {
      if (locked) {
        chmodSync(customCodexHome, 0o700);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  const overrideClassCases: readonly {
    readonly label: string;
    readonly codexPresent: boolean;
    readonly piPresent: boolean;
  }[] = [
    { label: "neither override", codexPresent: false, piPresent: false },
    { label: "only Codex override", codexPresent: true, piPresent: false },
    { label: "only Pi override", codexPresent: false, piPresent: true },
    { label: "both overrides", codexPresent: true, piPresent: true },
  ];

  for (const testCase of overrideClassCases) {
    test(`class property: ${testCase.label} produces matching status, causeCode, and ok flag`, () => {
      const root = testFolder("setup-74-ac9-class-");
      try {
        const { home, stateHome, env } = installCleanShellHome(root);
        if (testCase.codexPresent) {
          writeFileSync(join(home, ".codex", "AGENTS.override.md"), "# c\n");
        }
        if (testCase.piPresent) {
          writeFileSync(
            join(home, ".pi", "agent", "AGENTS.override.md"),
            "# p\n",
          );
        }

        const checked = runWithoutMutation(
          ["check", "--profile", "shell", "--json"],
          home,
          stateHome,
          env,
        );
        const expectedOk = !testCase.codexPresent && !testCase.piPresent;
        expect(checked.exitCode).toBe(expectedOk ? 0 : 3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: expectedOk
              ? "SUCCESS_UNCHANGED"
              : "DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE",
            data: {
              ok: expectedOk,
              instructionOverrides: [
                {
                  harness: "codex",
                  path: "~/.codex/AGENTS.override.md",
                  status: testCase.codexPresent ? "present" : "absent",
                },
                {
                  harness: "pi",
                  path: "~/.pi/agent/AGENTS.override.md",
                  status: testCase.piPresent ? "present" : "absent",
                },
              ],
            },
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
