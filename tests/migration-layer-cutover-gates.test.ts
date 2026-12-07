import { describe, expect, test } from "bun:test";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import {
  expandHomePath,
  linkGroups,
  linksForProfile,
  parseLinkMap,
  resolveProfile,
} from "../src/install/rules.ts";
import { prepareLayerCutover } from "../src/migration/cutover/plan.ts";
import {
  createConfigSplitFixture,
  runMigration,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  createLayerCutoverFixture,
  runLayerCutoverCli,
} from "./support/layer-cutover-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const repoRoot = join(import.meta.dir, "..");

function readEnvelopeMessage(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) return "";
  const message: unknown = Reflect.get(parsed, "message");
  return typeof message === "string" ? message : "";
}

function assertGateRefusal(
  fixture: {
    readonly home: string;
    readonly stateHome: string;
    readonly env: Readonly<Record<string, string>>;
  },
  args: readonly string[],
  expectedCause: string,
): { readonly parsed: unknown; readonly stdout: string } {
  const beforeHome = captureFingerprint(fixture.home);
  const beforeState = captureFingerprint(fixture.stateHome);
  const run = runLayerCutoverCli(fixture, args);
  expect(run.exitCode).toBe(3);
  expect(run.parsed).toMatchObject({
    result: {
      causeCode: expectedCause,
    },
  });
  expect(
    compareFingerprints(beforeHome, captureFingerprint(fixture.home)).equal,
  ).toBe(true);
  expect(
    compareFingerprints(beforeState, captureFingerprint(fixture.stateHome))
      .equal,
  ).toBe(true);
  return run;
}

describe("layer-cutover gates (AC-06) and group partition property", () => {
  test("refuses with CONFIG_SPLIT_NOT_DONE when config-split has not run or was reverted, while check still catches ancestor-linked paths", () => {
    const split = createConfigSplitFixture("setup-81-gate-split-");
    try {
      const checkBeforeSplit = runLayerCutoverCli(split, [
        "migration",
        "check",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(checkBeforeSplit.exitCode).toBe(3);
      expect(checkBeforeSplit.stdout).toContain(
        join(split.home, ".config", "git"),
      );

      assertGateRefusal(
        split,
        ["migration", "plan", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE",
      );
      assertGateRefusal(
        split,
        ["migration", "apply", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE",
      );

      expect(runMigration(split, "apply").exitCode).toBe(0);
      expect(runMigration(split, "revert").exitCode).toBe(0);

      assertGateRefusal(
        split,
        ["migration", "plan", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE",
      );
      assertGateRefusal(
        split,
        ["migration", "apply", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE",
      );
    } finally {
      rmSync(split.root, { recursive: true, force: true });
    }
  });

  test("refuses with LEDGER_EXISTS when group already has an un-reverted ledger", () => {
    const fixture = createLayerCutoverFixture("setup-81-gate-ledger-");
    try {
      expect(
        runLayerCutoverCli(fixture, [
          "migration",
          "apply",
          "layer-cutover",
          "--group",
          "shell",
          "--json",
        ]).exitCode,
      ).toBe(0);

      assertGateRefusal(
        fixture,
        ["migration", "plan", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_LEDGER_EXISTS",
      );
      assertGateRefusal(
        fixture,
        ["migration", "apply", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_LEDGER_EXISTS",
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("refuses with DESTINATION_REAL for a real file or symlink outside old checkout, graveyard, and setup", () => {
    const fixture = createLayerCutoverFixture("setup-81-gate-real-");
    try {
      const zshenv = join(fixture.home, ".zshenv");
      unlinkSync(zshenv);
      writeFileSync(zshenv, "real file\n", "utf8");

      assertGateRefusal(
        fixture,
        ["migration", "plan", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_DESTINATION_REAL",
      );
      assertGateRefusal(
        fixture,
        ["migration", "apply", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_DESTINATION_REAL",
      );

      unlinkSync(zshenv);
      const outside = join(fixture.root, "outside-target");
      writeFileSync(outside, "elsewhere\n", "utf8");
      symlinkSync(outside, zshenv);

      assertGateRefusal(
        fixture,
        ["migration", "plan", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_DESTINATION_REAL",
      );
      assertGateRefusal(
        fixture,
        ["migration", "apply", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_DESTINATION_REAL",
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("refuses with PRECONDITION_FAILED for leftover .setup-tmp, missing --group, or --group on config-split", () => {
    const fixture = createLayerCutoverFixture("setup-81-gate-precond-");
    try {
      const missingGroupPlan = assertGateRefusal(
        fixture,
        ["migration", "plan", "layer-cutover", "--json"],
        "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      );
      expect(readEnvelopeMessage(missingGroupPlan.parsed)).toContain("Repair:");
      const missingGroupApply = assertGateRefusal(
        fixture,
        ["migration", "apply", "layer-cutover", "--json"],
        "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      );
      expect(readEnvelopeMessage(missingGroupApply.parsed)).toContain(
        "Repair:",
      );
      const misplacedGroupPlan = assertGateRefusal(
        fixture,
        ["migration", "plan", "config-split", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      );
      expect(readEnvelopeMessage(misplacedGroupPlan.parsed)).toContain(
        "Repair:",
      );
      const misplacedGroupApply = assertGateRefusal(
        fixture,
        ["migration", "apply", "config-split", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      );
      expect(readEnvelopeMessage(misplacedGroupApply.parsed)).toContain(
        "Repair:",
      );

      const leftover = `${join(fixture.home, ".zshenv")}.setup-tmp`;
      writeFileSync(leftover, "leftover\n", "utf8");

      assertGateRefusal(
        fixture,
        ["migration", "plan", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      );
      assertGateRefusal(
        fixture,
        ["migration", "apply", "layer-cutover", "--group", "shell", "--json"],
        "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("refuses with PRECONDITION_FAILED when a setup source is missing and re-runs gates inside transaction", async () => {
    const fixture = createLayerCutoverFixture("setup-81-gate-source-");
    const repoCopy = testFolder("setup-81-repo-copy-");
    try {
      mkdirSync(join(repoCopy, "config"), { recursive: true });
      cpSync(
        join(repoRoot, "config", "links.json"),
        join(repoCopy, "config", "links.json"),
      );

      const missingSourcePlan = prepareLayerCutover({
        home: fixture.home,
        stateRoot: fixture.stateRoot,
        repoRoot: repoCopy,
        platform: "linux",
        group: "shell",
      });
      expect(missingSourcePlan.ok).toBe(false);
      if (!missingSourcePlan.ok) {
        expect(missingSourcePlan.causeCode).toBe(
          "DOMAIN_MIGRATION_PRECONDITION_FAILED",
        );
      }

      const zshenv = join(fixture.home, ".zshenv");
      const { contract, setup } = setupCli({
        repoRoot,
        home: fixture.home,
        stateRoot: fixture.stateRoot,
        platform: "linux",
        onMigrationBeforeTransaction: () => {
          unlinkSync(zshenv);
          writeFileSync(zshenv, "raced real file\n", "utf8");
        },
      });
      const ran = await runInProcess(
        contract,
        setup,
      )(["migration", "apply", "layer-cutover", "--group", "shell", "--json"]);
      expect(ran).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL",
          },
        },
      });
      expect(lstatSync(zshenv).isFile()).toBe(true);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
      rmSync(repoCopy, { recursive: true, force: true });
    }
  });

  test("dangling symlink into old checkout is classified as re-point by plan and flagged by check", () => {
    const fixture = createLayerCutoverFixture("setup-81-dangling-");
    try {
      const oldZshenv = join(fixture.checkout, ".zshenv");
      unlinkSync(oldZshenv);

      const planned = prepareLayerCutover({
        home: fixture.home,
        stateRoot: fixture.stateRoot,
        repoRoot,
        platform: "linux",
        group: "shell",
      });
      expect(planned.ok).toBe(true);
      if (planned.ok) {
        const zshenvRow = planned.rows.find(
          (row) => row.destination === resolve(join(fixture.home, ".zshenv")),
        );
        expect(zshenvRow?.state).toBe("planned");
      }

      const checked = runLayerCutoverCli(fixture, [
        "migration",
        "check",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(checked.exitCode).toBe(3);
      expect(checked.stdout).toContain(join(fixture.home, ".zshenv"));
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("AC-04: check fails when ~/.config links to a missing old checkout and stays clear with a real ~/.config folder", () => {
    const root = testFolder("setup-81-fix3-ancestor-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });

      const missingOldConfig = join(home, "code", "dotfiles", "config");
      const configLink = join(home, ".config");
      symlinkSync(missingOldConfig, configLink);

      const env: Readonly<Record<string, string>> = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
      };

      const profile = resolveProfile(undefined, process.platform);
      const allLinks = parseLinkMap(
        JSON.parse(
          readFileSync(join(repoRoot, "config", "links.json"), "utf8"),
        ),
      );
      const expectedConfigShellPaths = linksForProfile(allLinks, profile)
        .filter(
          (entry) =>
            entry.group === "shell" &&
            entry.destination.startsWith("~/.config/"),
        )
        .map((entry) => resolve(expandHomePath(entry.destination, home)))
        .sort();
      expect(expectedConfigShellPaths).toContain(
        resolve(join(home, ".config", "git")),
      );

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const checked = runLayerCutoverCli({ env }, [
        "migration",
        "check",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.migration.check",
          causeCode: "DOMAIN_MIGRATION_GROUP_NOT_CLEAR",
        },
      });
      const resultObj: unknown =
        typeof checked.parsed === "object" && checked.parsed !== null
          ? Reflect.get(checked.parsed, "result")
          : null;
      const dataObj: unknown =
        typeof resultObj === "object" && resultObj !== null
          ? Reflect.get(resultObj, "data")
          : null;
      const rawFindings: unknown =
        typeof dataObj === "object" && dataObj !== null
          ? Reflect.get(dataObj, "findings")
          : null;
      const actualPaths = Array.isArray(rawFindings)
        ? rawFindings
            .map((item: unknown) =>
              typeof item === "object" && item !== null
                ? String(Reflect.get(item, "path"))
                : "",
            )
            .sort()
        : [];
      expect(actualPaths).toEqual(expectedConfigShellPaths);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);

      unlinkSync(configLink);
      mkdirSync(configLink);

      const clearCheck = runLayerCutoverCli({ env }, [
        "migration",
        "check",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect({
        exitCode: clearCheck.exitCode,
        stderr: clearCheck.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(clearCheck.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.migration.check",
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            step: "layer-cutover",
            group: "shell",
            findings: [],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("property: across every closed group, plan --group <g> partitions config/links.json with every row in exactly one group", () => {
    const split = createConfigSplitFixture("setup-81-property-");
    try {
      expect(runMigration(split, "apply").exitCode).toBe(0);
      const stateRoot = join(split.stateHome, "setup");
      const allLinks = parseLinkMap(
        JSON.parse(
          readFileSync(join(repoRoot, "config", "links.json"), "utf8"),
        ),
      );
      const desktopLinks = linksForProfile(allLinks, "desktop");
      const seenByDest = new Map<string, string>();

      for (const group of linkGroups) {
        const planned = prepareLayerCutover({
          home: split.home,
          stateRoot,
          repoRoot,
          platform: "darwin",
          group,
        });
        expect(planned.ok).toBe(true);
        if (!planned.ok) continue;

        const expectedDests = desktopLinks
          .filter((entry) => entry.group === group)
          .map((entry) =>
            resolve(expandHomePath(entry.destination, split.home)),
          )
          .sort();
        const actualDests = planned.rows.map((row) => row.destination).sort();
        expect(actualDests).toEqual(expectedDests);

        for (const dest of actualDests) {
          expect(seenByDest.has(dest)).toBe(false);
          seenByDest.set(dest, group);
        }
      }

      const allDesktopDests = desktopLinks
        .map((entry) => resolve(expandHomePath(entry.destination, split.home)))
        .sort();
      expect([...seenByDest.keys()].sort()).toEqual(allDesktopDests);
    } finally {
      rmSync(split.root, { recursive: true, force: true });
    }
  });
});
