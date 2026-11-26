import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createConfigSplitFixture,
  createFifo,
  createListeningUnixSocket,
  isSocketReachableAt,
  runMigration,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { migrationApplyPauseWorkerPath } from "./support/migration-apply-pause-worker.ts";
import { testFolder } from "./support/test-folder.ts";

const cleanupPaths: string[] = [];
const activeClosers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const closer = activeClosers.pop();
    if (closer !== undefined) await closer();
  }
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

function readCauseCode(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) return "";
  const result: unknown = Reflect.get(parsed, "result");
  if (typeof result !== "object" || result === null) return "";
  const causeCode: unknown = Reflect.get(result, "causeCode");
  return typeof causeCode === "string" ? causeCode : "";
}

async function waitForReadyLine(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("READY\n")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value);
  }
  reader.releaseLock();
  return seen;
}

describe("migration config-split round 4 recovery gaps (MAG-227)", () => {
  test("1a: refuses revert when ~/code is replaced by a symlink to an outside copy after apply", () => {
    const fx = createConfigSplitFixture("setup-r4-code-link-");
    const outside = testFolder("setup-r4-outside-code-");
    cleanupPaths.push(fx.root, outside);

    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const codeDir = join(fx.home, "code");
    const outsideCode = join(outside, "code-copy");
    cpSync(codeDir, outsideCode, { recursive: true });
    const backupCode = join(fx.root, "code-real");
    renameSync(codeDir, backupCode);
    symlinkSync(outsideCode, codeDir);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");

    expect(revertRun.exitCode).toBe(3);
    expect(readCauseCode(revertRun.parsed)).toBe(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
    );
    expect(existsSync(join(outsideCode, "dotfiles", "config", "op"))).toBe(
      false,
    );
    expect(
      existsSync(join(outsideCode, "dotfiles", "config", "gh", "hosts.yml")),
    ).toBe(false);
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("1b: refuses revert when ~/code/dotfiles is replaced by a symlink to an outside copy after apply", () => {
    const fx = createConfigSplitFixture("setup-r4-dotfiles-link-");
    const outside = testFolder("setup-r4-outside-dotfiles-");
    cleanupPaths.push(fx.root, outside);

    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const outsideDotfiles = join(outside, "dotfiles-copy");
    cpSync(fx.checkout, outsideDotfiles, { recursive: true });
    const backupDotfiles = join(fx.root, "dotfiles-real");
    renameSync(fx.checkout, backupDotfiles);
    symlinkSync(outsideDotfiles, fx.checkout);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");

    expect(revertRun.exitCode).toBe(3);
    expect(readCauseCode(revertRun.parsed)).toBe(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
    );
    expect(existsSync(join(outsideDotfiles, "config", "op"))).toBe(false);
    expect(existsSync(join(outsideDotfiles, "config", "gh", "hosts.yml"))).toBe(
      false,
    );
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
  });

  for (const killPoint of [
    "revert:root-after-rename",
    "revert:root-reverted",
    "revert:row-reverted:move",
  ] as const) {
    test(`2: revert resumes and restores pre-apply Fingerprint after SIGKILL at ${killPoint}`, async () => {
      const fx = createConfigSplitFixture("setup-r4-revert-sigkill-");
      cleanupPaths.push(fx.root);
      const before = captureFingerprint(fx.home);
      expect(runMigration(fx, "apply").exitCode).toBe(0);

      const child = Bun.spawn(
        [process.execPath, "run", migrationApplyPauseWorkerPath, killPoint],
        {
          env: {
            ...process.env,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
            ...fx.env,
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      try {
        const seen = await waitForReadyLine(child.stdout);
        expect(seen).toContain("READY\n");
        child.kill("SIGKILL");
        await child.exited;
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }

      const resumeRun = runMigration(fx, "revert");
      expect(resumeRun.exitCode).toBe(0);
      expect(readCauseCode(resumeRun.parsed)).toBe("SUCCESS_COMPLETED");
      expect(
        compareFingerprints(before, captureFingerprint(fx.home), {
          afterRevert: true,
          allowLedgerFolder: join(fx.stateHome, "setup"),
        }),
      ).toEqual({ equal: true, differences: [] });
    });
  }

  test("2b: refuses resume when filesystem is externally modified during an interrupted revert", async () => {
    const fx = createConfigSplitFixture("setup-r4-revert-tamper-");
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        migrationApplyPauseWorkerPath,
        "revert:root-reverted",
      ],
      {
        env: {
          ...process.env,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          ...fx.env,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      const seen = await waitForReadyLine(child.stdout);
      expect(seen).toContain("READY\n");
      child.kill("SIGKILL");
      await child.exited;
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }

    writeFileSync(join(`${fx.homeConfig}.setup-new`, "tamper.txt"), "BAD\n");
    const before = captureFingerprint(fx.home);
    const resumeRun = runMigration(fx, "revert");

    expect(resumeRun.exitCode).toBe(3);
    expect(readCauseCode(resumeRun.parsed)).toBe(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
    );
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        allowLedgerFolder: join(fx.stateHome, "setup", "kernel"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  test("4a: refuses revert when a listening socket is created inside a moved runtime folder after apply, and socket stays reachable", async () => {
    const fx = createConfigSplitFixture("setup-r4-revert-socket-");
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const socketPath = join(fx.homeConfig, "herdr-core", "run", "live.sock");
    const sock = await createListeningUnixSocket(socketPath);
    activeClosers.push(sock.close);
    expect(isSocketReachableAt(socketPath, socketPath)).toBe(true);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");

    expect(revertRun.exitCode).toBe(3);
    expect(readCauseCode(revertRun.parsed)).toBe(
      "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
    );
    expect(isSocketReachableAt(socketPath, socketPath)).toBe(true);
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("4b: refuses revert when a FIFO is created inside a moved runtime folder after apply with nothing changed", () => {
    const fx = createConfigSplitFixture("setup-r4-revert-fifo-");
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const fifoPath = join(fx.homeConfig, "op", "live.pipe");
    createFifo(fifoPath);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");

    expect(revertRun.exitCode).toBe(3);
    expect(readCauseCode(revertRun.parsed)).toBe(
      "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
    );
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
  });
});
