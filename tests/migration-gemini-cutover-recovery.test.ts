import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  readdirSync,
  readFileSync,
  rmSync,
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
});
