import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type CliRun,
  runSetupCli,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import {
  context7Text,
  expectedBlock,
  expectOk,
  herdrHooksText,
  makeFixture,
  manifestOwnedValues,
  ownedKeyNames,
  runReadOnly,
  writeFixtureFile,
} from "./support/gemini-cutover-fixture.ts";
import { readJsonObject } from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

function geminiPointerOf(ran: CliRun): unknown {
  const result: unknown = Reflect.get(Object(ran.parsed), "result");
  const data: unknown = Reflect.get(Object(result), "data");
  const pointers: unknown = Reflect.get(Object(data), "pointers");
  return Array.isArray(pointers)
    ? pointers.find((item) => Reflect.get(Object(item), "harness") === "gemini")
    : undefined;
}

describe("gemini-cutover writes setup's instruction block and owned hook keys", () => {
  test("a Context7-only GEMINI.md gains the block once and first, herdr survives, a second apply is refused while the first ledger is active, and revert restores both files byte for byte", () => {
    const root = testFolder("gemini-cutover-roundtrip-");
    try {
      const fixture = makeFixture(root);
      seedPointerTargets(fixture.home);
      writeFixtureFile(fixture.geminiPath, context7Text);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);

      const planned = runReadOnly(
        ["migration", "plan", "gemini-cutover", "--json"],
        fixture,
      );
      expectOk(planned);
      expect(planned.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            step: "gemini-cutover",
            counts: { write: 2, unchanged: 0 },
            rows: [
              { action: "instruction-block", destination: fixture.geminiPath },
              { action: "owned-keys", destination: fixture.hooksPath },
            ],
          },
        },
      });

      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(
        `${expectedBlock}\n${context7Text}`,
      );
      const merged = readJsonObject(fixture.hooksPath);
      expect(Object.keys(merged).sort()).toEqual(
        ["herdr", ...ownedKeyNames].sort(),
      );
      const herdrDoc: unknown = JSON.parse(herdrHooksText);
      expect(Reflect.get(merged, "herdr")).toEqual(
        Reflect.get(Object(herdrDoc), "herdr"),
      );
      for (const name of ownedKeyNames) {
        expect(Reflect.get(merged, name)).toEqual(manifestOwnedValues()[name]);
      }

      const checked = runReadOnly(
        ["check", "--profile", "desktop", "--json"],
        fixture,
      );
      expect(geminiPointerOf(checked)).toEqual({
        harness: "gemini",
        destination: "~/.gemini/GEMINI.md",
        source: "pointer/gemini/GEMINI.md",
        status: "in-place",
      });
      expect(checked.stdout).not.toContain(".gemini/AGENTS.md");

      const again = runReadOnly(
        ["migration", "apply", "gemini-cutover", "--json"],
        fixture,
      );
      expect(again.exitCode).toBe(3);
      expect(again.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_MIGRATION_LEDGER_EXISTS" },
      });

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(context7Text);
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(herdrHooksText);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("missing files are created holding only setup's block and owned keys, and revert removes them", () => {
    const root = testFolder("gemini-cutover-missing-");
    try {
      const fixture = makeFixture(root);

      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(expectedBlock);
      expect(readJsonObject(fixture.hooksPath)).toEqual(manifestOwnedValues());

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(existsSync(fixture.geminiPath)).toBe(false);
      expect(existsSync(fixture.hooksPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a changed block is drift in setup check, apply rewrites only the block, and revert restores the changed block", () => {
    const root = testFolder("gemini-cutover-drift-");
    try {
      const fixture = makeFixture(root);
      const driftedBlock =
        "<!-- setup:instructions -->\nRead an older pointer.\n<!-- /setup:instructions -->\n";
      const original = `${driftedBlock}\n${context7Text}`;
      writeFixtureFile(fixture.geminiPath, original);

      const drifted = runReadOnly(
        ["check", "--profile", "desktop", "--json"],
        fixture,
      );
      expect(geminiPointerOf(drifted)).toMatchObject({
        destination: "~/.gemini/GEMINI.md",
        status: "different",
      });

      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(
        `${expectedBlock}\n${context7Text}`,
      );

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("revert removes only setup's block and keeps text written outside it after apply", () => {
    const root = testFolder("gemini-cutover-later-edit-");
    try {
      const fixture = makeFixture(root);
      writeFixtureFile(fixture.geminiPath, context7Text);
      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      appendFileSync(fixture.geminiPath, "A line Context7 added later.\n");

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(
        `${context7Text}A line Context7 added later.\n`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const malformedFiles = [
    {
      name: "a start marker without an end marker",
      text: `<!-- setup:instructions -->\nhalf a block\n${context7Text}`,
    },
    {
      name: "an end marker without a start marker",
      text: `${context7Text}<!-- /setup:instructions -->\n`,
    },
    {
      name: "two blocks",
      text: `${expectedBlock}\n${context7Text}\n${expectedBlock}`,
    },
    {
      name: "an end marker before the start marker",
      text: `<!-- /setup:instructions -->\n${context7Text}<!-- setup:instructions -->\n`,
    },
  ] as const;

  for (const malformed of malformedFiles) {
    test(`refuses ${malformed.name} with a cause and a Repair line, writing nothing`, () => {
      const root = testFolder("gemini-cutover-malformed-");
      try {
        const fixture = makeFixture(root);
        writeFixtureFile(fixture.geminiPath, malformed.text);

        for (const action of ["plan", "apply"] as const) {
          const refused = runReadOnly(
            ["migration", action, "gemini-cutover", "--json"],
            fixture,
          );
          expect(refused.exitCode).toBe(3);
          expect(refused.parsed).toMatchObject({
            result: { causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED" },
          });
          expect(refused.stdout).toContain("setup:instructions");
          expect(refused.stdout).toContain("Repair:");
        }
        expect(existsSync(fixture.hooksPath)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("refuses a hooks.json that is not valid JSON with a cause and a Repair line, writing nothing", () => {
    const root = testFolder("gemini-cutover-bad-json-");
    try {
      const fixture = makeFixture(root);
      writeFixtureFile(fixture.geminiPath, context7Text);
      writeFixtureFile(fixture.hooksPath, "{ not json\n");

      const refused = runReadOnly(
        ["migration", "apply", "gemini-cutover", "--json"],
        fixture,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED" },
      });
      expect(refused.stdout).toContain("hooks.json");
      expect(refused.stdout).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const nonDirectoryAncestors = [
    {
      name: "~/.gemini/config is a regular file",
      setup: (fixture: ReturnType<typeof makeFixture>) => {
        writeFixtureFile(fixture.geminiPath, context7Text);
        const configPath = join(fixture.home, ".gemini", "config");
        writeFixtureFile(configPath, "not a directory\n");
        return configPath;
      },
    },
    {
      name: "~/.gemini is a regular file",
      setup: (fixture: ReturnType<typeof makeFixture>) => {
        const geminiDirPath = join(fixture.home, ".gemini");
        writeFixtureFile(geminiDirPath, "not a directory\n");
        return geminiDirPath;
      },
    },
  ] as const;

  for (const ancestorCase of nonDirectoryAncestors) {
    test(`plan and apply refuse when ${ancestorCase.name} with a cause and a Repair line, writing nothing`, () => {
      const root = testFolder("gemini-cutover-ancestor-file-");
      try {
        const fixture = makeFixture(root);
        const blocker = ancestorCase.setup(fixture);

        for (const action of ["plan", "apply"] as const) {
          const refused = runReadOnly(
            ["migration", action, "gemini-cutover", "--json"],
            fixture,
          );
          expect(refused.exitCode).toBe(3);
          expect(refused.parsed).toMatchObject({
            result: { causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL" },
          });
          expect(refused.stdout).toContain(blocker);
          expect(refused.stdout).toContain("not a directory");
          expect(refused.stdout).toContain("Repair:");
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
