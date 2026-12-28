import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  context7Text,
  expectedBlock,
  expectOk,
  herdrHooksText,
  makeFixture,
  writeFixtureFile,
} from "./support/gemini-cutover-fixture.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

type TargetSlot =
  | "current-gemini"
  | "current-hooks"
  | "prior-gemini"
  | "prior-hooks"
  | "owned-keys-record";

type MalformedInput = {
  readonly name: string;
  readonly bytes: Buffer;
  readonly slots: readonly TargetSlot[];
};

const invalidUtf8Json = Buffer.from([
  0x7b, 0x22, 0x68, 0x65, 0x72, 0x64, 0x72, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d,
  0x0a,
]);

const malformedInputs: readonly MalformedInput[] = [
  {
    name: "invalid UTF-8",
    bytes: invalidUtf8Json,
    slots: [
      "current-gemini",
      "current-hooks",
      "prior-gemini",
      "prior-hooks",
      "owned-keys-record",
    ],
  },
  {
    name: "JSON array []",
    bytes: Buffer.from("[]\n", "utf8"),
    slots: ["current-hooks", "prior-hooks", "owned-keys-record"],
  },
  {
    name: "JSON null",
    bytes: Buffer.from("null\n", "utf8"),
    slots: ["current-hooks", "prior-hooks", "owned-keys-record"],
  },
  {
    name: 'JSON string "text"',
    bytes: Buffer.from('"text"\n', "utf8"),
    slots: ["current-hooks", "prior-hooks", "owned-keys-record"],
  },
  {
    name: "JSON number 7",
    bytes: Buffer.from("7\n", "utf8"),
    slots: ["current-hooks", "prior-hooks", "owned-keys-record"],
  },
  {
    name: "broken JSON",
    bytes: Buffer.from("{ broken\n", "utf8"),
    slots: ["current-hooks", "prior-hooks", "owned-keys-record"],
  },
  {
    name: "an unpaired marker",
    bytes: Buffer.from(`<!-- setup:instructions -->\nhalf\n${context7Text}`),
    slots: ["current-gemini", "prior-gemini"],
  },
  {
    name: "two blocks",
    bytes: Buffer.from(`${expectedBlock}\n${context7Text}\n${expectedBlock}`),
    slots: ["current-gemini", "prior-gemini"],
  },
  {
    name: "a bad pointer key",
    bytes: Buffer.from('{"not-a-pointer": {}}\n', "utf8"),
    slots: ["owned-keys-record"],
  },
];

function applyFixture(root: string): {
  readonly fixture: ReturnType<typeof makeFixture>;
  readonly ledgerDir: string;
  readonly ledgerPath: string;
} {
  const fixture = makeFixture(root);
  writeFixtureFile(fixture.geminiPath, context7Text);
  writeFixtureFile(fixture.hooksPath, herdrHooksText);
  expectOk(
    runSetupCli(
      ["migration", "apply", "gemini-cutover", "--json"],
      fixture.env,
    ),
  );
  const migrationDir = join(fixture.stateHome, "setup", "migration");
  const ledgerName = readdirSync(migrationDir).find((name) =>
    name.startsWith("gemini-cutover-"),
  );
  if (ledgerName === undefined)
    throw new Error("Expected gemini-cutover ledger");
  const ledgerDir = join(migrationDir, ledgerName);
  return { fixture, ledgerDir, ledgerPath: join(ledgerDir, "ledger.jsonl") };
}

function slotPath(
  slot: TargetSlot,
  fixture: ReturnType<typeof makeFixture>,
  ledgerDir: string,
): string {
  switch (slot) {
    case "current-gemini":
      return fixture.geminiPath;
    case "current-hooks":
      return fixture.hooksPath;
    case "prior-gemini":
      return join(ledgerDir, "before-0");
    case "prior-hooks":
      return join(ledgerDir, "before-1");
    case "owned-keys-record":
      return join(ledgerDir, "owned-keys-1.json");
  }
}

function setRowState(
  ledgerPath: string,
  rowIndex: number,
  state: string,
): void {
  const lines = readFileSync(ledgerPath, "utf8")
    .trimEnd()
    .split("\n")
    .map((line, index) => {
      if (index !== rowIndex) return line;
      const parsed: unknown = JSON.parse(line);
      return JSON.stringify({ ...Object(parsed), state });
    });
  writeFileSync(ledgerPath, `${lines.join("\n")}\n`);
}

function expectRevertRefusedUnchanged(
  fixture: ReturnType<typeof makeFixture>,
  ledgerDir: string,
  ledgerPath: string,
  expectedCauseCode: string,
): string {
  const beforeHome = captureFingerprint(fixture.home);
  const beforeLedger = readFileSync(ledgerPath, "utf8");
  const refused = runSetupCli(
    ["migration", "revert", "gemini-cutover", "--json"],
    fixture.env,
  );
  expect(refused.exitCode).toBe(3);
  expect(refused.parsed).toMatchObject({
    result: { causeCode: expectedCauseCode },
  });
  expect(refused.stdout).toContain("Repair:");
  expect(
    compareFingerprints(beforeHome, captureFingerprint(fixture.home))
      .differences,
  ).toEqual([]);
  expect(readFileSync(ledgerPath, "utf8")).toBe(beforeLedger);
  expect(existsSync(join(ledgerDir, "reverted.json"))).toBe(false);
  return refused.stdout;
}

describe("gemini-cutover revert validation", () => {
  for (const input of malformedInputs) {
    for (const slot of input.slots) {
      test(`refuses ${input.name} in ${slot} with a cause and Repair, leaving home and ledger untouched`, () => {
        const root = testFolder("gemini-revert-class-");
        try {
          const { fixture, ledgerDir, ledgerPath } = applyFixture(root);
          writeFileSync(slotPath(slot, fixture, ledgerDir), input.bytes);
          const expectedCause = slot.startsWith("current-")
            ? "DOMAIN_MIGRATION_REVERT_CONFLICT"
            : "DOMAIN_MIGRATION_LEDGER_INVALID";
          expectRevertRefusedUnchanged(
            fixture,
            ledgerDir,
            ledgerPath,
            expectedCause,
          );
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }

  for (const rowState of ["reverting", "started"] as const) {
    test(`refuses a ${rowState} row with complete records when its prior copy or owned-keys record is invalid, leaving home and ledger untouched`, () => {
      const root = testFolder(`gemini-revert-${rowState}-`);
      try {
        const { fixture, ledgerDir, ledgerPath } = applyFixture(root);
        setRowState(ledgerPath, 1, rowState);
        writeFileSync(join(ledgerDir, "before-1"), "[]\n");
        expectRevertRefusedUnchanged(
          fixture,
          ledgerDir,
          ledgerPath,
          "DOMAIN_MIGRATION_LEDGER_INVALID",
        );

        writeFileSync(join(ledgerDir, "before-1"), herdrHooksText);
        writeFileSync(
          join(ledgerDir, "owned-keys-1.json"),
          '{"not-a-pointer": {}}\n',
        );
        expectRevertRefusedUnchanged(
          fixture,
          ledgerDir,
          ledgerPath,
          "DOMAIN_MIGRATION_LEDGER_INVALID",
        );

        writeFileSync(join(ledgerDir, "owned-keys-1.json"), invalidUtf8Json);
        expectRevertRefusedUnchanged(
          fixture,
          ledgerDir,
          ledgerPath,
          "DOMAIN_MIGRATION_LEDGER_INVALID",
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("a started row with incomplete records is still skipped on revert while done rows revert cleanly", () => {
    const root = testFolder("gemini-revert-started-incomplete-");
    try {
      const { fixture, ledgerDir, ledgerPath } = applyFixture(root);
      setRowState(ledgerPath, 1, "started");
      unlinkSync(join(ledgerDir, "before-1"));
      writeFileSync(
        join(ledgerDir, "owned-keys-1.json"),
        '{"not-a-pointer": {}}\n',
      );
      const hooksBeforeRevert = readFileSync(fixture.hooksPath, "utf8");

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(context7Text);
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(hooksBeforeRevert);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
