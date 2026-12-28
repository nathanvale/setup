import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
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
  readLedgerRowStates,
  runApplyPausedAt,
  writeFixtureFile,
} from "./support/gemini-cutover-fixture.ts";
import {
  runSetupCli,
  runSetupScript,
  seedAppRepoCommands,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import { migrationApplyPauseWorkerPath } from "./support/migration-apply-pause-worker.ts";
import { readJsonObject } from "./support/owned-key-fixture.ts";
import { repoRoot } from "./support/pointer-fixture.ts";
import { repoRootWorkerPath } from "./support/repo-root-worker.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

function makeFixtureRepo(root: string): string {
  const fixtureRepo = join(root, "fixture-repo");
  for (const folder of ["owned-key", "pointer"]) {
    cpSync(join(repoRoot, folder), join(fixtureRepo, folder), {
      recursive: true,
    });
  }
  return fixtureRepo;
}

function readJsonText(text: string): object {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Expected a JSON object.");
  }
  return parsed;
}

function rewriteManifestKeys(
  fixtureRepo: string,
  edit: (keys: Record<string, unknown>) => void,
): void {
  const manifestPath = join(fixtureRepo, "owned-key", "gemini-hooks.json");
  const manifest = readJsonObject(manifestPath);
  const rawKeys: unknown = Reflect.get(manifest, "keys");
  const keys: Record<string, unknown> =
    typeof rawKeys === "object" && rawKeys !== null
      ? Object.fromEntries(Object.entries(rawKeys))
      : {};
  edit(keys);
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ ...manifest, keys }, null, 2)}\n`,
  );
}

async function readStream(
  reader: {
    read: () => Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  },
  stopAt: string | null,
): Promise<string> {
  const decoder = new TextDecoder();
  let seen = "";
  while (stopAt === null || !seen.includes(stopAt)) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value, { stream: true });
  }
  return seen;
}

describe("gemini-cutover recovery", () => {
  test("revert removes exactly the owned keys apply wrote, even after the owned-key manifest changes", () => {
    const root = testFolder("gemini-cutover-manifest-change-");
    try {
      const fixture = makeFixture(root);
      const fixtureRepo = makeFixtureRepo(root);
      const priorGitSafety = { PreToolUse: [{ note: "an older hook" }] };
      writeFixtureFile(
        fixture.hooksPath,
        `${JSON.stringify({ ...readJsonText(herdrHooksText), "git-safety": priorGitSafety }, null, 4)}\n`,
      );
      const runAt = (action: string) =>
        runSetupScript(
          [
            repoRootWorkerPath,
            fixtureRepo,
            "migration",
            action,
            "gemini-cutover",
            "--json",
          ],
          fixture.env,
        );

      expectOk(runAt("apply"));
      rewriteManifestKeys(fixtureRepo, (keys) => {
        Reflect.deleteProperty(keys, "/disk-hygiene");
        keys["/user-key"] = { from: "a later manifest" };
      });
      const applied = readJsonObject(fixture.hooksPath);
      writeFileSync(
        fixture.hooksPath,
        `${JSON.stringify({ ...applied, "user-key": { from: "the user" } }, null, 2)}\n`,
      );

      expectOk(runAt("revert"));
      const herdr: unknown = Reflect.get(readJsonText(herdrHooksText), "herdr");
      expect(readJsonObject(fixture.hooksPath)).toEqual({
        herdr,
        "git-safety": priorGitSafety,
        "user-key": { from: "the user" },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed prior-copy write stops apply with a Repair line, revert clears the ledger, and apply then succeeds", async () => {
    const root = testFolder("gemini-cutover-copy-fails-");
    const fixture = makeFixture(root);
    const migrationDir = join(fixture.stateHome, "setup", "migration");
    let ledgerDir = "";
    try {
      writeFixtureFile(fixture.geminiPath, context7Text);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);
      const child = Bun.spawn(
        [
          process.execPath,
          "run",
          migrationApplyPauseWorkerPath,
          "instruction-block",
          "gemini-cutover",
        ],
        {
          env: {
            ...process.env,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
            ...fixture.env,
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const reader = child.stdout.getReader();
      let output = "";
      try {
        expect(await readStream(reader, "READY\n")).toContain("READY\n");
        const ledgerName = readdirSync(migrationDir).find((name) =>
          name.startsWith("gemini-cutover-"),
        );
        ledgerDir = join(migrationDir, ledgerName ?? "missing");
        chmodSync(ledgerDir, 0o500);
        await child.stdin.end();
        output = await readStream(reader, null);
        await child.exited;
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
      chmodSync(ledgerDir, 0o700);
      expect(output).toContain("DOMAIN_MIGRATION_APPLY_FAILED");
      expect(output).toContain(
        "Repair: run setup migration revert gemini-cutover",
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(context7Text);
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(herdrHooksText);

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(context7Text);
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(herdrHooksText);

      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(
        `${expectedBlock}\n${context7Text}`,
      );
    } finally {
      if (ledgerDir !== "") chmodSync(ledgerDir, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("after setup install, the plan reports nothing to write and apply changes no file", () => {
    const root = testFolder("gemini-cutover-after-install-");
    try {
      const fixture = makeFixture(root);
      seedPointerTargets(fixture.home);
      seedAppRepoCommands(fixture.home);
      writeFixtureFile(fixture.geminiPath, context7Text);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);
      expectOk(
        runSetupCli(["install", "--profile", "desktop", "--json"], fixture.env),
      );

      const planned = runSetupCli(
        ["migration", "plan", "gemini-cutover", "--json"],
        fixture.env,
      );
      expectOk(planned);
      expect(planned.parsed).toMatchObject({
        result: { data: { counts: { write: 0, unchanged: 2 } } },
      });

      const beforeHome = captureFingerprint(fixture.home);
      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(
        compareFingerprints(beforeHome, captureFingerprint(fixture.home))
          .differences,
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("apply refuses a hooks.json edited after planning without overwriting it or writing its row records, and revert keeps the later edit", async () => {
    const root = testFolder("gemini-cutover-later-hooks-edit-");
    try {
      const fixture = makeFixture(root);
      writeFixtureFile(fixture.geminiPath, context7Text);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);
      const laterHooksText = `${JSON.stringify({ herdr: { SessionStart: [{ type: "command", command: "bash later-herdr.sh" }] } }, null, 2)}\n`;
      let homeAfterPause = captureFingerprint(fixture.home);
      let statesAtPause: readonly string[] = [];

      const { output, ledgerDir } = await runApplyPausedAt(
        "owned-keys",
        fixture,
        (pausedLedgerDir) => {
          writeFileSync(fixture.hooksPath, laterHooksText);
          homeAfterPause = captureFingerprint(fixture.home);
          statesAtPause = readLedgerRowStates(pausedLedgerDir);
        },
      );
      expect(output).toContain("DOMAIN_MIGRATION_APPLY_FAILED");
      expect(output).toContain("changed");
      expect(output).toContain(
        "Repair: run setup migration revert gemini-cutover",
      );
      expect(
        compareFingerprints(homeAfterPause, captureFingerprint(fixture.home))
          .differences,
      ).toEqual([]);
      expect(readLedgerRowStates(ledgerDir)).toEqual(statesAtPause);
      expect(statesAtPause).toEqual(["done", "started"]);
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(laterHooksText);
      expect(existsSync(join(ledgerDir, "before-1"))).toBe(false);
      expect(existsSync(join(ledgerDir, "owned-keys-1.json"))).toBe(false);

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(context7Text);
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(laterHooksText);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const liveChangeCases = [
    {
      name: "a file that appeared after planning",
      mode: "owned-keys" as const,
      expectedStates: ["done", "started"] as const,
      seedHooks: false,
      mutate: (fixture: ReturnType<typeof makeFixture>) => {
        writeFixtureFile(fixture.hooksPath, herdrHooksText);
      },
      verifyAfter: (fixture: ReturnType<typeof makeFixture>) => {
        expect(readFileSync(fixture.hooksPath, "utf8")).toBe(herdrHooksText);
      },
      recordFiles: ["before-1", "before-missing-1", "owned-keys-1.json"],
    },
    {
      name: "a file that disappeared after planning",
      mode: "owned-keys" as const,
      expectedStates: ["done", "started"] as const,
      seedHooks: true,
      mutate: (fixture: ReturnType<typeof makeFixture>) => {
        unlinkSync(fixture.hooksPath);
      },
      verifyAfter: (fixture: ReturnType<typeof makeFixture>) => {
        expect(existsSync(fixture.hooksPath)).toBe(false);
      },
      recordFiles: ["before-1", "owned-keys-1.json"],
    },
    {
      name: "a file replaced by a directory after planning",
      mode: "owned-keys" as const,
      expectedStates: ["done", "started"] as const,
      seedHooks: true,
      mutate: (fixture: ReturnType<typeof makeFixture>) => {
        unlinkSync(fixture.hooksPath);
        mkdirSync(fixture.hooksPath);
      },
      verifyAfter: (fixture: ReturnType<typeof makeFixture>) => {
        expect(existsSync(fixture.hooksPath)).toBe(true);
      },
      recordFiles: ["before-1", "owned-keys-1.json"],
    },
    {
      name: "a GEMINI.md edited after planning",
      mode: "instruction-block" as const,
      expectedStates: ["started", "planned"] as const,
      seedHooks: true,
      mutate: (fixture: ReturnType<typeof makeFixture>) => {
        writeFixtureFile(
          fixture.geminiPath,
          `${context7Text}Added after planning.\n`,
        );
      },
      verifyAfter: (fixture: ReturnType<typeof makeFixture>) => {
        expect(readFileSync(fixture.geminiPath, "utf8")).toBe(
          `${context7Text}Added after planning.\n`,
        );
      },
      recordFiles: ["before-0"],
    },
    {
      name: "a file that turned non-UTF-8 after planning",
      mode: "owned-keys" as const,
      expectedStates: ["done", "started"] as const,
      seedHooks: true,
      mutate: (fixture: ReturnType<typeof makeFixture>) => {
        writeFileSync(fixture.hooksPath, Buffer.from([0x7b, 0xff, 0x7d]));
      },
      verifyAfter: (fixture: ReturnType<typeof makeFixture>) => {
        expect(
          readFileSync(fixture.hooksPath).equals(
            Buffer.from([0x7b, 0xff, 0x7d]),
          ),
        ).toBe(true);
      },
      recordFiles: ["before-1", "owned-keys-1.json"],
    },
  ] as const;

  for (const liveCase of liveChangeCases) {
    test(`apply refuses ${liveCase.name} without changing home after pause, keeping other row states and writing no row records`, async () => {
      const root = testFolder("gemini-cutover-live-change-");
      try {
        const fixture = makeFixture(root);
        writeFixtureFile(fixture.geminiPath, context7Text);
        if (liveCase.seedHooks) {
          writeFixtureFile(fixture.hooksPath, herdrHooksText);
        }
        let homeAfterPause = captureFingerprint(fixture.home);
        let statesAtPause: readonly string[] = [];

        const { output, ledgerDir } = await runApplyPausedAt(
          liveCase.mode,
          fixture,
          (pausedLedgerDir) => {
            liveCase.mutate(fixture);
            homeAfterPause = captureFingerprint(fixture.home);
            statesAtPause = readLedgerRowStates(pausedLedgerDir);
          },
        );
        expect(output).toContain("DOMAIN_MIGRATION_APPLY_FAILED");
        expect(output).toContain(
          "Repair: run setup migration revert gemini-cutover",
        );
        expect(
          compareFingerprints(homeAfterPause, captureFingerprint(fixture.home))
            .differences,
        ).toEqual([]);
        expect(readLedgerRowStates(ledgerDir)).toEqual(statesAtPause);
        expect(statesAtPause).toEqual([...liveCase.expectedStates]);
        liveCase.verifyAfter(fixture);
        for (const recordFile of liveCase.recordFiles) {
          expect(existsSync(join(ledgerDir, recordFile))).toBe(false);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("revert removes a leftover .setup-tmp file from a failed apply so the next apply succeeds", async () => {
    const root = testFolder("gemini-cutover-leftover-tmp-");
    try {
      const fixture = makeFixture(root);
      writeFixtureFile(fixture.geminiPath, context7Text);
      writeFixtureFile(fixture.hooksPath, herdrHooksText);
      const tempPath = `${fixture.hooksPath}.setup-tmp`;

      const { output } = await runApplyPausedAt("owned-keys", fixture, () => {
        writeFixtureFile(tempPath, "partial write\n");
      });
      expect(output).toContain("DOMAIN_MIGRATION_APPLY_FAILED");
      expect(existsSync(tempPath)).toBe(true);

      expectOk(
        runSetupCli(
          ["migration", "revert", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(existsSync(tempPath)).toBe(false);
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(context7Text);
      expect(readFileSync(fixture.hooksPath, "utf8")).toBe(herdrHooksText);

      expectOk(
        runSetupCli(
          ["migration", "apply", "gemini-cutover", "--json"],
          fixture.env,
        ),
      );
      expect(readFileSync(fixture.geminiPath, "utf8")).toBe(
        `${expectedBlock}\n${context7Text}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
