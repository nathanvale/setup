import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { seedPublishPauseWorkerPath } from "./support/seed-publish-pause-worker.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

type SeedFixture = {
  readonly root: string;
  readonly home: string;
  readonly stateHome: string;
  readonly env: Readonly<Record<string, string>>;
};

function makeFixtureEnv(root: string): SeedFixture {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const { binDir } = makeInstallStubBin(root);
  return {
    root,
    home,
    stateHome,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}

async function withFixture<T>(
  prefix: string,
  run: (fixture: SeedFixture) => Promise<T> | T,
): Promise<T> {
  const root = testFolder(prefix);
  try {
    return await run(makeFixtureEnv(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function waitForReadyLine(
  stream: ReadableStream<Uint8Array>,
): Promise<{ readonly readyLine: string; readonly rest: Promise<string> }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value, { stream: true });
  }
  const newlineIndex = seen.indexOf("\n");
  const readyLine = newlineIndex === -1 ? seen : seen.slice(0, newlineIndex);
  const trailing = newlineIndex === -1 ? "" : seen.slice(newlineIndex + 1);
  const rest = (async () => {
    let output = trailing;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      output += decoder.decode(chunk.value, { stream: true });
    }
    output += decoder.decode();
    reader.releaseLock();
    return output;
  })();
  return { readyLine, rest };
}

function spawnPausedInstall(env: Readonly<Record<string, string>>) {
  const spawnEnv: Record<string, string | undefined> = {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...env,
  };
  if (!Object.hasOwn(env, "XDG_DATA_HOME")) {
    delete spawnEnv.XDG_DATA_HOME;
  }
  return Bun.spawn([process.execPath, "run", seedPublishPauseWorkerPath], {
    env: spawnEnv,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function withPausedInstall(
  env: Readonly<Record<string, string>>,
  run: (paused: {
    readonly child: ReturnType<typeof spawnPausedInstall>;
    readonly stagingPath: string;
    readonly stderrRest: Promise<string>;
  }) => Promise<void>,
): Promise<void> {
  const child = spawnPausedInstall(env);
  try {
    const { readyLine, rest } = await waitForReadyLine(child.stderr);
    expect(readyLine.startsWith("READY ")).toBe(true);
    const stagingPath = readyLine.slice("READY ".length);
    await run({ child, stagingPath, stderrRest: rest });
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
}

function expectSeedEnvelope(
  parsed: unknown,
  commandIdentity: "setup.install" | "setup.check",
  destination: string,
  seed: Readonly<Record<string, unknown>>,
): void {
  expect(parsed).toMatchObject({
    result: {
      commandIdentity,
      data: {
        seeds: [
          {
            destination,
            source: "config/superwhisper",
            ...seed,
          },
        ],
      },
    },
  });
}

describe("seed staging and publish safety (MAG-227)", () => {
  test("leaves an unrelated ~/.local/share/superwhisper.setup-tmp/unrelated.txt untouched during install", async () => {
    await withFixture("seeds-unrelated-tmp-", ({ home, env }) => {
      const sharePath = join(home, ".local", "share");
      const unrelatedDir = join(sharePath, "superwhisper.setup-tmp");
      const unrelatedFile = join(unrelatedDir, "unrelated.txt");
      mkdirSync(unrelatedDir, { recursive: true });
      writeFileSync(unrelatedFile, "do not delete me\n", "utf8");

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      expect(existsSync(unrelatedFile)).toBe(true);
      expect(readFileSync(unrelatedFile, "utf8")).toBe("do not delete me\n");
      expect(
        existsSync(
          join(sharePath, "superwhisper", "settings", "settings.json"),
        ),
      ).toBe(true);
    });
  });

  test("refuses and writes nothing through the link when ~/.local/share is swapped for a symlink while paused, leaving link target and HOME otherwise unchanged", async () => {
    await withFixture("seeds-swap-link-", async ({ root, home, env }) => {
      const sharePath = join(home, ".local", "share");
      const movedSharePath = join(home, ".local", "share-relocated");
      const externalTarget = join(root, "external-share-target");
      mkdirSync(externalTarget, { recursive: true });
      writeFileSync(join(externalTarget, "keep.txt"), "keep\n", "utf8");

      await withPausedInstall(env, async ({ child, stderrRest }) => {
        renameSync(sharePath, movedSharePath);
        symlinkSync(externalTarget, sharePath);
        const beforeTarget = captureFingerprint(externalTarget);
        const beforeHome = captureFingerprint(home);

        await child.stdin.end();
        const [exitCode, rest] = await Promise.all([child.exited, stderrRest]);

        expect(exitCode).not.toBe(0);
        expect(lstatSync(sharePath).isSymbolicLink()).toBe(true);
        expect(readlinkSync(sharePath)).toBe(externalTarget);
        expect(existsSync(join(externalTarget, "superwhisper"))).toBe(false);
        expect(
          compareFingerprints(beforeTarget, captureFingerprint(externalTarget))
            .equal,
        ).toBe(true);
        expect(
          compareFingerprints(beforeHome, captureFingerprint(home)).equal,
        ).toBe(true);
        expect(rest.length).toBeGreaterThanOrEqual(0);
      });
    });
  });

  test("fails single rename without writing anywhere when parent is swapped for a symlink to another folder because staging and destination share the parent", async () => {
    await withFixture(
      "seeds-shared-parent-rename-",
      async ({ root, home, env }) => {
        const sharePath = join(home, ".local", "share");
        const movedSharePath = join(home, ".local", "share-relocated");
        const externalTarget = join(root, "external-rename-target");
        mkdirSync(externalTarget, { recursive: true });
        writeFileSync(join(externalTarget, "keep.txt"), "keep\n", "utf8");

        await withPausedInstall(env, async ({ stagingPath }) => {
          const stagedPayload = join(stagingPath, "payload");
          renameSync(sharePath, movedSharePath);
          symlinkSync(externalTarget, sharePath);
          const beforeTarget = captureFingerprint(externalTarget);

          let renameErrorCode: unknown = null;
          try {
            await rename(stagedPayload, join(sharePath, "superwhisper"));
          } catch (error) {
            renameErrorCode = Reflect.get(Object(error), "code");
          }

          expect(renameErrorCode).toBe("ENOENT");
          expect(existsSync(join(externalTarget, "superwhisper"))).toBe(false);
          expect(
            compareFingerprints(
              beforeTarget,
              captureFingerprint(externalTarget),
            ).equal,
          ).toBe(true);
        });
      },
    );
  });

  test("refuses and leaves link and target untouched when destination is replaced with a symlink while paused", async () => {
    await withFixture("seeds-dest-swap-link-", async ({ root, home, env }) => {
      const destDir = join(home, ".local", "share", "superwhisper");
      const externalTarget = join(root, "external-dest-target");
      mkdirSync(externalTarget, { recursive: true });
      writeFileSync(join(externalTarget, "keep.txt"), "keep\n", "utf8");

      await withPausedInstall(
        env,
        async ({ child, stagingPath, stderrRest }) => {
          symlinkSync(externalTarget, destDir);
          const beforeTarget = captureFingerprint(externalTarget);

          await child.stdin.end();
          const [exitCode] = await Promise.all([child.exited, stderrRest]);

          expect(exitCode).not.toBe(0);
          expect(lstatSync(destDir).isSymbolicLink()).toBe(true);
          expect(readlinkSync(destDir)).toBe(externalTarget);
          expect(
            compareFingerprints(
              beforeTarget,
              captureFingerprint(externalTarget),
            ).equal,
          ).toBe(true);
          expect(existsSync(stagingPath)).toBe(false);
        },
      );
    });
  });

  test("leaves a user file inside a destination folder created while paused untouched and reports present", async () => {
    await withFixture("seeds-race-user-file-", async ({ home, env }) => {
      const destDir = join(home, ".local", "share", "superwhisper");

      await withPausedInstall(
        env,
        async ({ child, stagingPath, stderrRest }) => {
          mkdirSync(destDir, { mode: 0o700 });
          chmodSync(destDir, 0o700);
          writeFileSync(join(destDir, ".gitignore"), "*.secret\n", "utf8");
          writeFileSync(join(destDir, "notes.txt"), "user content\n", "utf8");

          await child.stdin.end();
          const [exitCode, stdoutText] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            stderrRest,
          ]);

          expect(exitCode).toBe(0);
          const destStat = lstatSync(destDir);
          expect(destStat.isDirectory()).toBe(true);
          expect(destStat.mode & 0o777).toBe(0o700);
          expect(readdirSync(destDir).sort()).toEqual([
            ".gitignore",
            "notes.txt",
          ]);
          expect(readFileSync(join(destDir, ".gitignore"), "utf8")).toBe(
            "*.secret\n",
          );
          expect(readFileSync(join(destDir, "notes.txt"), "utf8")).toBe(
            "user content\n",
          );
          expect(existsSync(stagingPath)).toBe(false);
          expectSeedEnvelope(JSON.parse(stdoutText), "setup.install", destDir, {
            status: "present",
            changed: false,
          });
        },
      );
    });
  });

  test("leaves an empty 0700 destination present before install untouched with mode kept and reported present", async () => {
    await withFixture("seeds-preexisting-empty-0700-", ({ home, env }) => {
      const destDir = join(home, ".local", "share", "superwhisper");
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
      chmodSync(destDir, 0o700);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expectSeedEnvelope(installed.parsed, "setup.install", destDir, {
        status: "present",
        changed: false,
      });
      const destStat = lstatSync(destDir);
      expect(destStat.isDirectory()).toBe(true);
      expect(destStat.mode & 0o777).toBe(0o700);
      expect(readdirSync(destDir)).toEqual([]);
    });
  });

  test("does not depend on an incomplete-marker file inside a destination folder", async () => {
    await withFixture("seeds-no-incomplete-marker-", ({ home, env }) => {
      const destDir = join(home, ".local", "share", "superwhisper");
      mkdirSync(destDir, { recursive: true });
      const markerLikeFile = join(destDir, ".setup-seed-incomplete");
      writeFileSync(markerLikeFile, "user file\n", "utf8");

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expectSeedEnvelope(checked.parsed, "setup.check", destDir, {
        status: "present",
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expectSeedEnvelope(installed.parsed, "setup.install", destDir, {
        status: "present",
        changed: false,
      });
      expect(readFileSync(markerLikeFile, "utf8")).toBe("user file\n");
    });
  });

  test("never replaces an empty ~/.local/share/superwhisper (mode 0700) created while paused", async () => {
    await withFixture("seeds-race-empty-dir-", async ({ home, env }) => {
      const destDir = join(home, ".local", "share", "superwhisper");

      await withPausedInstall(
        env,
        async ({ child, stagingPath, stderrRest }) => {
          mkdirSync(destDir, { mode: 0o700 });
          chmodSync(destDir, 0o700);

          await child.stdin.end();
          const [exitCode, stdoutText] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            stderrRest,
          ]);

          const destStat = lstatSync(destDir);
          expect(destStat.isDirectory()).toBe(true);
          expect(destStat.mode & 0o777).toBe(0o700);
          expect(readdirSync(destDir)).toEqual([]);
          expect(existsSync(stagingPath)).toBe(false);
          expect(exitCode).toBe(0);
          expectSeedEnvelope(JSON.parse(stdoutText), "setup.install", destDir, {
            status: "present",
            changed: false,
          });
        },
      );
    });
  });

  test("recovers cleanly after SIGKILL mid-copy: check reports missing meanwhile and next install completes without visible stale staging", async () => {
    await withFixture("seeds-sigkill-recovery-", async ({ home, env }) => {
      const sharePath = join(home, ".local", "share");
      const destDir = join(sharePath, "superwhisper");

      await withPausedInstall(env, async ({ child }) => {
        child.kill("SIGKILL");
        await child.exited;
      });

      const checkedDuring = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checkedDuring.exitCode).not.toBe(0);
      expectSeedEnvelope(checkedDuring.parsed, "setup.check", destDir, {
        status: "missing",
      });

      const visibleEntriesBeforeRetry = readdirSync(sharePath).filter(
        (name) => !name.startsWith("."),
      );
      expect(visibleEntriesBeforeRetry).toEqual([]);

      const retried = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: retried.exitCode, stderr: retried.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expectSeedEnvelope(retried.parsed, "setup.install", destDir, {
        status: "created",
        changed: true,
      });

      const visibleEntriesAfterRetry = readdirSync(sharePath).filter(
        (name) => !name.startsWith("."),
      );
      expect(visibleEntriesAfterRetry).toEqual(["superwhisper"]);
      expect(
        existsSync(
          join(sharePath, "superwhisper", "settings", "settings.json"),
        ),
      ).toBe(true);
    });
  });
});
