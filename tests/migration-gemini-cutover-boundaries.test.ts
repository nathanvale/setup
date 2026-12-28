import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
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
  findGeminiLedgerDir,
  herdrHooksText,
  makeFixture,
  runApplyPausedAt,
  setLedgerRowState,
  writeFixtureFile,
} from "./support/gemini-cutover-fixture.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const badUtf8Bytes = Buffer.from([0x7b, 0xff, 0x7d]);
const utf8BomBytes = Buffer.from([0xef, 0xbb, 0xbf]);
const userOwnedMarkersText =
  "<!-- setup:instructions -->\nmy own words\n<!-- /setup:instructions -->\n";

type RowStateCase =
  | "planned"
  | "started-without-records"
  | "started-with-records"
  | "done";

type DestinationCondition =
  | "bad-byte"
  | "malformed-content"
  | "missing"
  | "directory";

const rowStates: readonly RowStateCase[] = [
  "planned",
  "started-without-records",
  "started-with-records",
  "done",
];

const conditions: readonly DestinationCondition[] = [
  "bad-byte",
  "malformed-content",
  "missing",
  "directory",
];

function mutateDestination(
  path: string,
  condition: DestinationCondition,
  malformedContent: string,
): void {
  if (existsSync(path)) {
    rmSync(path, { recursive: true, force: true });
  }
  switch (condition) {
    case "bad-byte":
      writeFileSync(path, badUtf8Bytes);
      return;
    case "malformed-content":
      writeFileSync(path, malformedContent);
      return;
    case "missing":
      return;
    case "directory":
      mkdirSync(path, { recursive: true });
      return;
  }
}

function assertDestinationUntouched(
  path: string,
  condition: DestinationCondition,
  malformedContent: string,
): void {
  switch (condition) {
    case "bad-byte":
      expect(readFileSync(path).equals(badUtf8Bytes)).toBe(true);
      return;
    case "malformed-content":
      expect(readFileSync(path, "utf8")).toBe(malformedContent);
      return;
    case "missing":
      expect(existsSync(path)).toBe(false);
      return;
    case "directory":
      expect(lstatSync(path).isDirectory()).toBe(true);
      return;
  }
}

function prepareRowState(
  ledgerDir: string,
  rowIndex: number,
  rowState: RowStateCase,
  recordFiles: readonly string[],
): string {
  const ledgerPath = join(ledgerDir, "ledger.jsonl");
  if (rowState === "planned") {
    setLedgerRowState(ledgerPath, rowIndex, "planned");
    for (const file of recordFiles) unlinkSync(join(ledgerDir, file));
  } else if (rowState === "started-without-records") {
    setLedgerRowState(ledgerPath, rowIndex, "started");
    for (const file of recordFiles) unlinkSync(join(ledgerDir, file));
  } else if (rowState === "started-with-records") {
    setLedgerRowState(ledgerPath, rowIndex, "started");
  }
  return ledgerPath;
}

function runRevertClassCase(params: {
  readonly prefix: string;
  readonly seedGemini: boolean;
  readonly targetRowIndex: 0 | 1;
  readonly rowState: RowStateCase;
  readonly condition: DestinationCondition;
  readonly recordFiles: readonly string[];
  readonly malformedContent: string;
}): void {
  const root = testFolder(params.prefix);
  const skipped =
    params.rowState === "planned" ||
    params.rowState === "started-without-records";
  try {
    const fixture = makeFixture(root);
    if (params.seedGemini) writeFixtureFile(fixture.geminiPath, context7Text);
    writeFixtureFile(fixture.hooksPath, herdrHooksText);
    expectOk(
      runSetupCli(
        ["migration", "apply", "gemini-cutover", "--json"],
        fixture.env,
      ),
    );
    const ledgerDir = findGeminiLedgerDir(fixture.stateHome);
    const ledgerPath = prepareRowState(
      ledgerDir,
      params.targetRowIndex,
      params.rowState,
      params.recordFiles,
    );
    const targetPath =
      params.targetRowIndex === 0 ? fixture.geminiPath : fixture.hooksPath;
    mutateDestination(targetPath, params.condition, params.malformedContent);
    const beforeHome = captureFingerprint(fixture.home);
    const beforeLedger = readFileSync(ledgerPath, "utf8");
    const ran = runSetupCli(
      ["migration", "revert", "gemini-cutover", "--json"],
      fixture.env,
    );

    if (skipped) {
      expectOk(ran);
      if (params.targetRowIndex === 1) {
        expect(readFileSync(fixture.geminiPath, "utf8")).toBe(context7Text);
      } else {
        expect(readFileSync(fixture.hooksPath, "utf8")).toBe(herdrHooksText);
      }
      assertDestinationUntouched(
        targetPath,
        params.condition,
        params.malformedContent,
      );
      return;
    }

    expect(ran.exitCode).toBe(3);
    expect(ran.parsed).toMatchObject({
      result: { causeCode: "DOMAIN_MIGRATION_REVERT_CONFLICT" },
    });
    expect(ran.stdout).toContain("Repair:");
    expect(
      compareFingerprints(beforeHome, captureFingerprint(fixture.home))
        .differences,
    ).toEqual([]);
    expect(readFileSync(ledgerPath, "utf8")).toBe(beforeLedger);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const skippedHooksAfterFailCases = [
  {
    name: "bad UTF-8 bytes",
    mutate: (hooksPath: string) => {
      writeFileSync(hooksPath, badUtf8Bytes);
    },
    verify: (hooksPath: string) => {
      expect(readFileSync(hooksPath).equals(badUtf8Bytes)).toBe(true);
    },
  },
  {
    name: "a missing file",
    mutate: (hooksPath: string) => {
      unlinkSync(hooksPath);
    },
    verify: (hooksPath: string) => {
      expect(existsSync(hooksPath)).toBe(false);
    },
  },
  {
    name: "a directory",
    mutate: (hooksPath: string) => {
      unlinkSync(hooksPath);
      mkdirSync(hooksPath);
    },
    verify: (hooksPath: string) => {
      expect(lstatSync(hooksPath).isDirectory()).toBe(true);
    },
  },
] as const;

describe("gemini-cutover revert skips unapplied rows", () => {
  for (const pauseCase of skippedHooksAfterFailCases) {
    test(`revert succeeds when apply failed at hooks.json after it became ${pauseCase.name}, restoring GEMINI.md and leaving hooks.json untouched`, async () => {
      const root = testFolder("setup-agy96-p1-1-");
      try {
        const fixture = makeFixture(root);
        writeFixtureFile(fixture.geminiPath, context7Text);
        writeFixtureFile(fixture.hooksPath, herdrHooksText);

        const { output } = await runApplyPausedAt("owned-keys", fixture, () => {
          pauseCase.mutate(fixture.hooksPath);
        });
        expect(output).toContain("DOMAIN_MIGRATION_APPLY_FAILED");

        expectOk(
          runSetupCli(
            ["migration", "revert", "gemini-cutover", "--json"],
            fixture.env,
          ),
        );
        expect(readFileSync(fixture.geminiPath, "utf8")).toBe(context7Text);
        pauseCase.verify(fixture.hooksPath);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe("gemini-cutover absent-before durability", () => {
  test("revert leaves an appeared GEMINI.md with setup markers byte-identical when apply refused it before writing", async () => {
    const root = testFolder("setup-agy96-p1-2-refused-");
    try {
      const fixture = makeFixture(root);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);

      const { output } = await runApplyPausedAt(
        "instruction-block",
        fixture,
        () => {
          writeFixtureFile(fixture.geminiPath, userOwnedMarkersText);
        },
      );
      expect(output).toContain("DOMAIN_MIGRATION_APPLY_FAILED");

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(existsSync(fixture.geminiPath)).toBe(true);
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(
        userOwnedMarkersText,
      );
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(herdrHooksText);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("revert removes an absent-before GEMINI.md when row 0 crashed as started after writing its absent-before record", () => {
    const root = testFolder("setup-agy96-p1-2-crash-");
    try {
      const fixture = makeFixture(root);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);
      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      const ledgerDir = findGeminiLedgerDir(fixture.stateHome);
      expect(existsSync(join(ledgerDir, "before-missing-0"))).toBe(true);
      setLedgerRowState(join(ledgerDir, "ledger.jsonl"), 0, "started");

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(existsSync(fixture.geminiPath)).toBe(false);
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(herdrHooksText);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const rowState of ["done", "reverting"] as const) {
    test(`revert refuses a ${rowState} absent-before row whose absent-before record is missing, leaving home and ledger untouched`, () => {
      const root = testFolder(`setup-agy96-p1-2-missing-${rowState}-`);
      try {
        const fixture = makeFixture(root);
        writeFixtureFile(fixture.hooksPath, herdrHooksText);
        expectOk(
          runSetupCli(
            ["migration", "apply", "gemini-cutover", "--json"],
            fixture.env,
          ),
        );
        const ledgerDir = findGeminiLedgerDir(fixture.stateHome);
        const ledgerPath = join(ledgerDir, "ledger.jsonl");
        setLedgerRowState(ledgerPath, 0, rowState);
        unlinkSync(join(ledgerDir, "before-missing-0"));

        const beforeHome = captureFingerprint(fixture.home);
        const beforeLedger = readFileSync(ledgerPath, "utf8");
        const refused = runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        );
        expect(refused.exitCode).toBe(3);
        expect(refused.parsed).toMatchObject({
          result: { causeCode: "DOMAIN_MIGRATION_LEDGER_INVALID" },
        });
        expect(refused.stdout).toContain("Repair:");
        expect(
          compareFingerprints(beforeHome, captureFingerprint(fixture.home))
            .differences,
        ).toEqual([]);
        expect(readFileSync(ledgerPath, "utf8")).toBe(beforeLedger);
        expect(existsSync(join(ledgerDir, "reverted.json"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

function isSkippedRowState(rowState: RowStateCase): boolean {
  return rowState === "planned" || rowState === "started-without-records";
}

const existingFileClassCases = rowStates.flatMap((rowState) =>
  conditions.map((condition) => ({
    rowState,
    condition,
    skipped: isSkippedRowState(rowState),
  })),
);

const absentBeforeClassCases = rowStates.flatMap((rowState) =>
  conditions
    .filter(
      (condition) => isSkippedRowState(rowState) || condition !== "missing",
    )
    .map((condition) => ({
      rowState,
      condition,
      skipped: isSkippedRowState(rowState),
    })),
);

describe("gemini-cutover revert row-state and destination class", () => {
  for (const entry of existingFileClassCases) {
    test(`existing-file row in ${entry.rowState} with ${entry.condition} at destination is ${entry.skipped ? "skipped and untouched" : "refused with cause and Repair"}`, () => {
      runRevertClassCase({
        prefix: "setup-agy96-class-file-",
        seedGemini: true,
        targetRowIndex: 1,
        rowState: entry.rowState,
        condition: entry.condition,
        recordFiles: ["before-1", "owned-keys-1.json"],
        malformedContent: "{ broken json\n",
      });
    });
  }

  for (const entry of absentBeforeClassCases) {
    test(`absent-before row in ${entry.rowState} with ${entry.condition} at destination is ${entry.skipped ? "skipped and untouched" : "refused with cause and Repair"}`, () => {
      runRevertClassCase({
        prefix: "setup-agy96-class-absent-",
        seedGemini: false,
        targetRowIndex: 0,
        rowState: entry.rowState,
        condition: entry.condition,
        recordFiles: ["before-missing-0"],
        malformedContent: `<!-- setup:instructions -->\nhalf\n${context7Text}`,
      });
    });
  }
});

describe("gemini-cutover backup BOM and live read errors", () => {
  test("apply keeps a byte-identical before-0 backup including a leading UTF-8 BOM, and revert restores the file byte-identically", () => {
    const root = testFolder("setup-agy96-bom-");
    try {
      const fixture = makeFixture(root);
      const originalBytes = Buffer.concat([
        utf8BomBytes,
        Buffer.from(context7Text, "utf8"),
      ]);
      mkdirSync(join(fixture.home, ".gemini"), { recursive: true });
      writeFileSync(fixture.geminiPath, originalBytes);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);

      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      const ledgerDir = findGeminiLedgerDir(fixture.stateHome);
      expect(
        readFileSync(join(ledgerDir, "before-0")).equals(originalBytes),
      ).toBe(true);
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(
        `${expectedBlock}\n${context7Text}`,
      );

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath).equals(originalBytes)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("apply fails with DOMAIN_MIGRATION_APPLY_FAILED and EACCES when a live file becomes mode 000 before its row write", async () => {
    const root = testFolder("setup-agy96-unreadable-");
    const fixture = makeFixture(root);
    try {
      writeFixtureFile(fixture.geminiPath, context7Text);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);

      const { output } = await runApplyPausedAt("owned-keys", fixture, () => {
        chmodSync(fixture.hooksPath, 0o000);
      });
      expect(output).toContain("DOMAIN_MIGRATION_APPLY_FAILED");
      expect(output).toContain("EACCES");
      expect(output).toContain(
        "Repair: run setup migration revert gemini-cutover",
      );
      expect(output).not.toContain("DOMAIN_MIGRATION_UNCONFIRMED");
    } finally {
      if (existsSync(fixture.hooksPath)) chmodSync(fixture.hooksPath, 0o600);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
